# WSL shell for OpenCode / OpenChamber

Windows OpenCode V2 server plugin (tested with 2.4.5). Install on the **server** used by the desktop client. Copy this directory, including `runner.py` and `package.json`, to `~/.config/opencode/plugins/wsl-shell/`. Do not register a second copy in `opencode.json`. Requires WSL with `--cd` support, `/bin/bash`, and Python 3.8+ in each selected distribution. No npm or pip install. Native Windows `shell` stays available.

```text
wsl_shell(distro="Debian", command="ss -lntp")
wsl_shell(distro="Ubuntu", command="make -j4", workdir="/home/me/app", background=true)
wsl_wait(job_id="<returned UUID>", timeout=30000)
wsl_stop(job_id="<returned UUID>")
```

Each call returns JSON text with `job_id`, `state`, and available output. Final states: `completed`, `failed`, `timed_out`, `stopped`. `exit_code` is the launcher exit status (normally Bash's exit status). Combined output retains the last 32 KiB, marked `output_truncated` if clipped. Repeated waits and stops of a finished job return its saved result. IDs belong to the originating session and are retained for one hour after completion, while the plugin remains loaded.

- `workdir`: absolute Linux or Windows drive path. Defaults to the session location, including matching `\\wsl.localhost\DISTRO\...` paths.
- Both timeouts are optional milliseconds. The execution timeout stops the process group; a wait timeout only returns `state: "running", reason: "wait_timeout"` if the command has not finished. No implicit deadline.
- A user `steer` message releases foreground `wsl_shell` and `wsl_wait` calls in that session with `reason: "steer"`. A `queue` message leaves them alone. Use `wsl_wait` to collect the result; this plugin does not send an unsolicited completion message.
- Jobs are noninteractive, with closed command stdin. Stop, execution timeout and plugin unload terminate the Linux process group. A program that deliberately starts a separate session/group is outside that guarantee. A command's group is also cleaned up when its leader exits; use `background=true`, not shell `&`, for a managed job.
- This tool executes commands with the WSL user's access. Configure OpenCode permissions for **`wsl_shell`** (for example `{"action":"wsl_shell","resource":"*","effect":"ask"}`); it is an independent tool, not the native PowerShell command scanner.
