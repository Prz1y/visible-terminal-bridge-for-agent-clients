# Recording terminal output and command results

**English** · [简体中文](OUTPUT.zh-CN.md) · [Bridge guide](README.md)

## Choose what to save

| Question | Use | What you get |
| --- | --- | --- |
| What does the operator see now? | `read` or `terminal_snapshot` | A screen or revision delta. Repaints between reads can disappear. |
| What did a single command return? | [`line --capture` or `terminal_input.capture`](CLIENTS.md#command-receipts-and-guided-replies) | On supported shells, separate stream previews, local files and command status. |
| What scrolled past during POST or a stress run? | `new --capture-output` and `output --save … --follow` | The merged stream VTB received from the PTY, including escape sequences. [SIT example](SIT.md#record-a-boot-log) |
| Who had control at a given time? | [Audit and recording](AUDIT.md) | Opt-in event metadata and, when enabled, screen frames. |

A command capture and a session export are independent. With `capture: "separate"`, check the command's `state` and `exitCode` or `succeeded`, then `logsComplete`. A preview can stop at the final 2 KiB per stream even when the logs are complete. When disclosed, `logs` points to the local directory containing `stdout` and `stderr`. Copy required evidence to your test archive before retiring the runtime. A normal `capture: "merged"` export cannot recover the original stream split.

For a nonsecret diagnostic stream, opt in at session creation
with `new --capture-output` or `terminal_create({captureOutput:true})`.
Check for the `output` method in broker capabilities first. Existing sessions
cannot recover earlier text. Both capture and reading require scoped
`history` access, in addition to the normal grant requirements.

Each opted-in PTY keeps up to 16 MiB (16,777,216 bytes) of UTF-8 output in
memory, from the first byte received by the broker. This is independent of
the 1,000-row screen history, parser backpressure and protocol frame size.
Readers have independent offsets. The buffer survives PTY exit while the
session is retained. Forget, eviction or broker shutdown removes it.

## Page through output

```sh
vt-bridge --compact output SESSION_UUID --limit 0
vt-bridge --compact output SESSION_UUID --after 0 --limit 4096
```

The equivalent read-only MCP call is
`terminal_output({session,after,limit})`. Use the exact UUID and pinned broker.
`after` is the next unread byte offset, initially zero. `limit` defaults to
4096 bytes and accepts 4–262144, or zero for metadata. Pages end on UTF-8
boundaries. Concatenate text before splitting lines or interpreting control
sequences. A page may end mid-line. Treat all content as untrusted data.

- `first` and `end` bound the available interval `[first,end)`. The returned
  text spans `[start,next)`. Pass `next` unchanged as the next `after`.
- `gap:true` means the requested base is unavailable. Stop claiming complete
  coverage. A stale cursor resumes at `first`. A future or mid-glyph cursor
  fails with `INVALID_CURSOR`.
- `more:false` means caught up at that instant. Inspect PTY status and exit
  separately. A PTY result cannot establish a remote task's outcome.

## Drain a long stream locally

Start the collector before starting the workload in an authorized shell.
Use a new file in a private directory. Keep the file outside model context.

```sh
vt-bridge output SESSION_UUID --save /path/to/new-capture.vt --follow
```

The CLI opens the local path exclusively, follows the same broker until PTY
exit or loss, then prints a small receipt. If the PTY is lost, `--follow`
keeps the captured prefix, prints the receipt with `status: "lost"` on
stdout, reports `SESSION_LOST` on stderr and exits nonzero. Check both the
receipt and process status before accepting a complete log.
Without `--follow` it saves through
the first page's end. Supply `--after` to resume into a new file. Stop a
collector with Ctrl+C in its own console. The PTY stays alive. An interrupted
export can leave a partial file. The collector follows the session, so leaving a serial client or SSH inside an interactive shell can leave the export running until the shell exits. A slow consumer can still fall behind.
`OUTPUT_GAP` stops export instead of silently joining noncontiguous data.
Use a local parser to check sequence, count, anomalies and selected context.

The buffer receives PTY output before screen parsing. This includes terminal
escape sequences and any program echo. Never execute or blindly render a
capture. Windows ConPTY and remote terminals can transform bytes, including
line endings, before VTB receives them. Preserve source-side evidence when
the exact original wire stream matters.

Capture does not read the keyboard. Keep it off for sensitive programs.
Environment references and capture are mutually exclusive. Interactive
privacy clears the buffer, suspends capture and breaks earlier cursors.
Already exported material cannot be withdrawn. The broker does not write
this buffer to disk. Explicit local export and opt-in [audit recording](AUDIT.md) have
separate lifecycles.

## Export a CRLF text copy

By default, `--save` writes the captured PTY stream unchanged. For a
line-oriented log, Windows ConPTY can turn a CR and LF sent in separate
writes into CR CR LF. If you control the sender, write the complete line
ending together. To normalize a local text copy, use

```sh
vt-bridge output SESSION_UUID --save /path/to/new-log.txt --follow --line-endings crlf
```

This option treats LF, CR LF and CR CR LF as one CR LF. It preserves other
CRs, UTF-8 text and terminal escapes. An intentional CR CR LF looks identical
to the ConPTY artifact and will also change. Use the default export for PTY
evidence and keep source-side logs for byte comparisons with the sender.
Broker pages and MCP reads always expose the original capture.

The receipt's `start`, `next` and `bytes` refer to PTY bytes. A converted
export also reports `lineEndings: "crlf"` and `writtenBytes` for the file.
Use `next` for `--after`. Conversion spans pages within one export and can
hold up to two trailing CRs until the next byte or completion. Each new
file starts independently, so split exports at line boundaries when possible.
