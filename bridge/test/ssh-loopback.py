"""Optional integration fixture. Use real OpenSSH on loopback, no system sshd."""
import json
import logging
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

import paramiko
from ssh_capture import run_capture
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, NoEncryption

CLI = Path(__file__).resolve().parents[1] / "src" / "cli.js"
NODE = shutil.which("node")
logging.getLogger("paramiko").setLevel(logging.CRITICAL)


def cli(env, *args, error=None, stdin=None):
    proc = subprocess.run([NODE, str(CLI), *args], capture_output=True, env=env, timeout=25, input=stdin)
    if error:
        assert proc.returncode and json.loads(proc.stderr)["error"]["code"] == error, proc.stderr
        return
    if proc.returncode:
        raise RuntimeError(proc.stderr.decode())
    return json.loads(proc.stdout)


def handoff(remote, agent, session, old_lease):
    """An operator on the broker host and an agent connecting over SSH."""
    actor = cli(remote, "grant", "--role", "human", "--name", "operator", "--session", session,
                "--allow", "read", "--allow", "attach", "--allow", "human-input")
    credential = Path(remote["VTB_RUNTIME_DIR"]) / ("client-" + actor["principalId"] + ".json")
    with subprocess.Popen([NODE, str(CLI), "relay"], env={**remote, "VTB_CREDENTIAL_FILE": str(credential)},
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8") as viewer:
        deadline = threading.Timer(30, viewer.kill)
        deadline.start()

        def exchange(number, method, **params):
            viewer.stdin.write(json.dumps(dict(id=number, method=method, params=params,
                                               brokerInstanceId=remote["VTB_BROKER_INSTANCE_ID"])) + "\n")
            viewer.stdin.flush()
            for line in viewer.stdout:
                message = json.loads(line)
                if "event" not in message:
                    assert message["id"] == number and "error" not in message, method
                    return message["result"]
            raise RuntimeError("Lost the local viewer")

        try:
            exchange(1, "hello", minProtocol=3, maxProtocol=3, role="human")
            view = exchange(2, "attach", session=session, cols=90, rows=25)
            exchange(3, "human-input", viewId=view["viewId"], text="\t")
            current = cli(agent, "wait", session, "--text", "BRIDGE_TUI_TAB")
            assert current["matched"] and current["snapshot"]["control"]["owner"] == "human"
            cli(agent, "key", session, "--lease-stdin", "left", stdin=old_lease, error="LEASE_REVOKED")
            cli(agent, "acquire", session, "--agent", "remote", error="HUMAN_CONTROL")
            exchange(4, "human-grant", viewId=view["viewId"])
            exchange(5, "detach", viewId=view["viewId"])
        finally:
            viewer.stdin.close()
            try:
                viewer.wait(timeout=5)
            except subprocess.TimeoutExpired:
                viewer.kill()
            deadline.cancel()
    fresh = cli(agent, "acquire", session, "--agent", "remote")
    assert fresh["lease"].encode() != old_lease
    assert cli(agent, "read", session)["control"]["generation"] == fresh["control"]["generation"]
    cli(agent, "release", session, "--lease-stdin", stdin=fresh["lease"].encode())
    print("PASS local human priority, old SSH lease rejection and explicit handoff on the same target PTY")


class Endpoint(paramiko.ServerInterface):
    def __init__(self, user_key):
        self.user_key = user_key
        self.ready = threading.Event()

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        if username == "fixture" and key == self.user_key:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session" and chanid == 0:
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        if command != b"vt-bridge relay":
            return False
        self.ready.set()
        return True


def serve(listener, host_key, user_key, env, stopped, drop_receipt):
    while not stopped.is_set():
        try:
            sock, addr = listener.accept()
        except socket.timeout:
            continue
        assert addr[0] == "127.0.0.1"
        endpoint = Endpoint(user_key)
        transport = paramiko.Transport(sock)
        transport.add_server_key(host_key)
        try:
            transport.start_server(server=endpoint)
            chan = transport.accept(4)
            if not chan or not endpoint.ready.wait(4):
                continue
            with subprocess.Popen([NODE, str(CLI), "relay"], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, bufsize=0, env=env) as child:
                def stream_responses():
                    try:
                        while data := child.stdout.readline():
                            if drop_receipt.is_set() and json.loads(data).get("result", {}).get("submitted"):
                                drop_receipt.clear()
                                transport.close()
                                return
                            chan.sendall(data)
                    except (OSError, EOFError):
                        pass
                sender = threading.Thread(target=stream_responses, daemon=True)
                sender.start()
                try:
                    chan.settimeout(20)
                    while data := chan.recv(65536):
                        child.stdin.write(data)
                finally:
                    child.stdin.close()
                    try:
                        child.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        child.kill()
                    sender.join(timeout=2)
        except (EOFError, OSError, paramiko.SSHException):
            pass
        finally:
            transport.close()
            sock.close()


def run(root, listener):
    envs = []
    for suffix in ("a", "b"):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VTB_")}
        env["VTB_RUNTIME_DIR"] = str(root / suffix)
        envs.append(env)

    stopped = threading.Event()
    drop_receipt = threading.Event()
    server = None
    started = []
    try:
        targets = []
        for env in envs:
            identity = cli(env, "start")
            env["VTB_BROKER_INSTANCE_ID"] = identity["brokerInstanceId"]
            started.append(env)
            assert cli(env, "info")["runtimeDirectory"] == env["VTB_RUNTIME_DIR"]
            targets.append(cli(env, "new", "--name", "same", "--program", NODE, "--", str(CLI.parents[1] / "test" / "tui-fixture.js")))
        local, remote = envs
        assert targets[0]["pid"] != targets[1]["pid"]
        target = targets[1]
        grant = cli(remote, "grant", "--role", "agent", "--name", "remote", "--session", target["id"],
                    "--allow", "read", "--allow", "lease", "--allow", "input")
        issued = root / "b" / ("client-" + grant["principalId"] + ".json")
        relay = {**remote, "VTB_CREDENTIAL_FILE": str(issued)}
        # Inherit the private runtime ACL even when TEMP has additional readers.
        private = root / "a" / "user-key"
        private.write_bytes(Ed25519PrivateKey.generate().private_bytes(
            Encoding.PEM, PrivateFormat.OpenSSH, NoEncryption()))
        private.chmod(0o600)
        client_key = paramiko.Ed25519Key.from_private_key_file(str(private))
        host = paramiko.RSAKey.generate(2048)
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        listener.settimeout(0.25)
        port = listener.getsockname()[1]
        config = root / "ssh-config"
        known = root / "known_hosts"
        config.write_text(f'Host test-relay\n  HostName 127.0.0.1\n  User fixture\n  Port {port}\n'
                          f'  IdentityFile "{private.as_posix()}"\n  IdentitiesOnly yes\n'
                          f'  UserKnownHostsFile "{known.as_posix()}"\n  UpdateHostKeys no\n')
        server = threading.Thread(target=serve, args=(listener, host, client_key, relay, stopped, drop_receipt), daemon=True)
        server.start()
        env = {**local, "VTB_SSH_HOST": "test-relay", "VTB_SSH_CONFIG": str(config),
               "VTB_BROKER_INSTANCE_ID": remote["VTB_BROKER_INSTANCE_ID"]}
        known.write_text("")
        cli(env, "info", error="SSH_HOST_KEY")
        known.write_text(f"[127.0.0.1]:{port} {host.get_name()} {host.get_base64()}\n")
        cli({**env, "VTB_BROKER_INSTANCE_ID": local["VTB_BROKER_INSTANCE_ID"]}, "info", error="STALE_INSTANCE")
        info = cli(env, "info")
        assert info["access"]["principalId"] == grant["principalId"]
        assert info["sshHost"] == "test-relay" and info["brokerInstanceId"] == remote["VTB_BROKER_INSTANCE_ID"]
        assert info["transport"] == "ssh" and "list.details" in info["capabilities"]["features"]
        print("PASS OpenSSH loopback, strict host verification, delegated grant and stale endpoint rejection")
        assert cli(env, "read", "same")["pid"] == target["pid"]
        assert cli(local, "read", "same")["pid"] == targets[0]["pid"]
        cli(env, "read", targets[0]["id"], error="FORBIDDEN")
        owner = cli(env, "acquire", target["id"], "--agent", "remote")
        lease = owner["lease"].encode()
        operation = str(uuid.uuid4())
        drop_receipt.set()
        cli(env, "key", target["id"], "--lease-stdin", "left", "--operation-id", operation,
            stdin=lease, error="STATE_UNKNOWN")
        assert not drop_receipt.is_set()
        resumed = cli(env, "wait", target["id"], "--text", "BRIDGE_TUI_LEFT")
        assert resumed["matched"] and resumed["snapshot"]["pid"] == target["pid"]
        assert sum("BRIDGE_TUI_LEFT" in line for line in resumed["snapshot"]["lines"]) == 1
        assert cli(env, "operation-status", target["id"], "--operation-id", operation)["state"] == "submitted"
        print("PASS interrupted encrypted channel after write, receipt query and no input replay")
        handoff(remote, env, target["id"], lease)
        sample = CLI.parents[1] / "examples" / "client.mjs"
        reader = subprocess.run([NODE, str(sample), "list"], capture_output=True, env=env, timeout=25, check=True)
        assert json.loads(reader.stdout)["sessions"] == [{"id": target["id"], "name": "same", "status": "running"}]
        cli(remote, "revoke", grant["principalId"])
        cli(env, "info", error="AUTHENTICATION_FAILED")
        assert cli(remote, "read", "same")["pid"] == target["pid"]
        print("PASS two identically named sessions, separate brokers, SSH reconnect, PTY input and revocation")
        run_capture(root, local, host, client_key, config, known, Endpoint, cli)
    finally:
        stopped.set()
        if server:
            server.join(timeout=8)
        for env in started:
            for item in cli(env, "list", "--status", "active"):
                cli(env, "close", item["id"])
            cli(env, "stop")
            deadline = time.monotonic() + 8
            while (Path(env["VTB_RUNTIME_DIR"]) / "broker.owner").exists():
                assert time.monotonic() < deadline
                time.sleep(0.05)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="vtb-ssh-") as folder, socket.socket() as listener:
        run(Path(folder), listener)
