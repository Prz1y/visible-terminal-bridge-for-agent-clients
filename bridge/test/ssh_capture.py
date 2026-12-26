"""Loopback fixture for a visible OpenSSH shell plus a separate SFTP transfer."""
import os
import re
import shutil
import socket
import subprocess
import threading
import uuid
from pathlib import Path

import paramiko


def run_capture(root, local, host_key, client_key, config, known, endpoint_type, cli):
    windows = os.name == "nt"
    git = Path(os.environ.get("ProgramFiles", "")) / "Git"
    bash = str(git / "bin/bash.exe") if windows else shutil.which("bash")
    servers = [git / "usr/lib/ssh/sftp-server.exe"] if windows else [
        Path("/usr/lib/openssh/sftp-server"), Path("/usr/libexec/sftp-server"), Path("/usr/libexec/openssh/sftp-server")]
    sftp = next((item for item in servers if item.is_file()), None)
    if not sftp or not bash or not Path(bash).is_file() or not shutil.which("sftp"):
        print("SKIP SSH command capture requires Bash, OpenSSH SFTP client and server")
        return
    version = subprocess.check_output([bash, "--noprofile", "--norc", "-c", 'echo "$BASH_VERSINFO"'], timeout=5)
    if int(version.strip()) < 5:
        print("SKIP SSH command capture requires Bash 5+")
        return
    stopped = threading.Event()

    class Capture(endpoint_type):
        shell = False

        def check_channel_pty_request(self, *args):
            return True

        def check_channel_exec_request(self, channel, command):
            if command != b"vtb-capture-fixture":
                return False
            self.shell = True
            self.ready.set()
            return True

        def check_channel_subsystem_request(self, channel, name):
            if name != "sftp":
                return False
            self.ready.set()
            return True

    def serve_client(sock):
        endpoint = Capture(client_key)
        transport = paramiko.Transport(sock)
        transport.add_server_key(host_key)
        try:
            transport.start_server(server=endpoint)
            channel = transport.accept(5)
            if not channel or not endpoint.ready.wait(5):
                return
            args = [bash, "--noprofile", "--norc", "-i"] if endpoint.shell else [str(sftp)]
            env = {k: v for k, v in os.environ.items() if k.upper() in (
                "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "SYSTEMDRIVE", "LANG")}
            env.update(HOME=str(root), PS1="CAPTURE_READY> ", TERM="xterm")
            if windows:
                # Git's SFTP server loads the MSYS runtime from its own usr/bin.
                env["PATH"] = str(git / "usr/bin") + os.pathsep + os.environ["PATH"]
                env["TEMP"] = env["TMP"] = str(root)
            master = slave = None
            if endpoint.shell and not windows:
                master, slave = os.openpty()
            with subprocess.Popen(args, cwd=root, env=env, bufsize=0,
                                  stdin=slave or subprocess.PIPE, stdout=slave or subprocess.PIPE,
                                  stderr=subprocess.STDOUT if endpoint.shell else subprocess.DEVNULL) as child:
                if slave is not None:
                    os.close(slave)

                def send():
                    try:
                        while data := os.read(master or child.stdout.fileno(), 32768):
                            channel.sendall(data)
                    except (OSError, EOFError):
                        pass

                sender = threading.Thread(target=send, daemon=True)
                sender.start()
                try:
                    channel.settimeout(1)
                    while not stopped.is_set() and child.poll() is None:
                        try:
                            data = channel.recv(32768)
                        except socket.timeout:
                            continue
                        if not data:
                            break
                        if master is not None:
                            os.write(master, data)
                        else:
                            child.stdin.write(data.replace(b"\r", b"\n") if endpoint.shell else data)
                finally:
                    if master is not None:
                        os.close(master)
                    else:
                        child.stdin.close()
                    try:
                        child.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=3)
                    sender.join(timeout=2)
                    channel.send_exit_status(child.returncode)
        except (EOFError, OSError, paramiko.SSHException):
            pass
        finally:
            transport.close()
            sock.close()

    def accept(listener):
        while not stopped.is_set():
            try:
                conn, addr = listener.accept()
            except socket.timeout:
                continue
            if addr[0] == "127.0.0.1":
                threading.Thread(target=serve_client, args=(conn,), daemon=True).start()

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        listener.settimeout(0.25)
        port = listener.getsockname()[1]
        capture_config = root / "capture-ssh-config"
        capture_config.write_text(re.sub(r"Port \d+", f"Port {port}", config.read_text().replace("test-relay", "capture-shell")))
        with known.open("a") as stream:
            stream.write(f"[127.0.0.1]:{port} {host_key.get_name()} {host_key.get_base64()}\n")
        server = threading.Thread(target=accept, args=(listener,), daemon=True)
        server.start()
        env = {**local, "VTB_CAPTURE_SSH_HOST": "capture-shell", "VTB_SSH_CONFIG": str(capture_config)}
        session = None
        try:
            session = cli(env, "new", "--program", shutil.which("ssh"), "--", "-tt", "-F", str(capture_config),
                          "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "capture-shell", "vtb-capture-fixture")["id"]
            initial = cli(env, "wait", session, "--text", "CAPTURE_READY>", "--timeout", "6000")
            assert initial["matched"], initial["snapshot"]["lines"][-10:]
            owner = cli(env, "acquire", session, "--agent", "fixture", "--include-snapshot")
            args = ["line", session, "--lease-stdin", "--generation", str(owner["control"]["generation"])]
            lease = owner["lease"].encode()
            setup = cli(env, *args, "--text", "export VTB_CHECK=original; printf 'SET%s\\n' UP", "--until",
                        "SETUP", "--settle-quiet-ms", "200", stdin=lease)
            assert setup["reason"] == "matched", setup["reason"]
            result = cli(env, *args, "--operation-id", str(uuid.uuid4()), "--expect", str(setup["snapshot"]["revision"]),
                         "--capture", "ssh-bash", "--text",
                         "printf '%s' \"$VTB_CHECK\"; printf 'warn' >&2; (exit 6)", stdin=lease)
            assert result["state"] == "completed" and result["exitCode"] == 6, result
            assert result["settled"] and result.get("cursorLine", "").strip().endswith("CAPTURE_READY>"), result
            assert result["stdout"] == "original" and result["stderr"] == "warn", result
            assert result["logsComplete"] and "cleanupPending" not in result, result
            assert (Path(result["logs"]) / "stdout").read_bytes() == b"original"
            assert cli(env, "read", session)["pid"] == initial["snapshot"]["pid"]
            print("PASS real OpenSSH PTY client, Bash stream split, SFTP logs, command exit 6 and same active SSH session")
            def capture(text):
                revision = cli(env, "read", session)["revision"]
                return cli(env, *args, "--operation-id", str(uuid.uuid4()), "--expect", str(revision),
                           "--capture", "ssh-bash", "--text", text, stdin=lease)

            def cleanup_pending(result, names):
                directory = result.get("cleanupPending")
                if directory:
                    assert re.fullmatch(r"/tmp/vtb-[0-9a-f]{32}", directory), directory
                    batch = ["cd " + directory, *("-rm " + name for name in names), "rmdir " + directory]
                    subprocess.run(["sftp", "-q", "-b", "-", "-F", str(capture_config), "capture-shell"],
                                   input=("\n".join(batch) + "\n").encode(), check=True, capture_output=True, timeout=15)

            # Remove one captured stream while the shell owns the synthetic
            # capture directory, so SFTP can still retrieve the status and stdout.
            incomplete = capture('sleep 0.2; printf kept; rm -- "$_vtbd/stderr"; (exit 11)')
            try:
                assert incomplete["state"] == "completed" and incomplete["exitCode"] == 11, incomplete
                assert incomplete["stdout"] == "kept" and incomplete["stderr"] is None, incomplete
                assert not incomplete["logsComplete"] and incomplete["logError"] == "CAPTURE_TRANSFER_FAILED", incomplete
                assert "cleanupPending" in incomplete, incomplete
            finally:
                cleanup_pending(incomplete, ["stdout", "stderr", "status.json", "capture.bash"])
            print("PASS a missing SFTP stream preserves actual exit 11 and the available local stream")

            # An unrelated synthetic file prevents remote rmdir after the
            # streams and status have been copied. The local logs are complete.
            retained = capture('printf verified; : >"$_vtbd/cleanup-fixture"')
            try:
                assert retained["state"] == "completed" and retained["exitCode"] == 0, retained
                assert retained["stdout"] == "verified" and retained["logsComplete"], retained
                assert "cleanupPending" in retained, retained
            finally:
                cleanup_pending(retained, ["cleanup-fixture"])
            print("PASS remote cleanup failure preserves the complete local capture")
        finally:
            if session:
                cli(env, "close", session)
            stopped.set()
            server.join(timeout=3)
