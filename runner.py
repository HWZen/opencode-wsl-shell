"""Fixed WSL-side supervisor. stdin is a private channel from the plugin."""
import json
import os
import select
import signal
import subprocess
import sys


def main():
    command = json.loads(sys.stdin.buffer.readline())
    # The command never inherits the control channel. A separate session lets
    # us stop a pipeline or a shell and its children without touching other jobs.
    proc = subprocess.Popen(
        ["/bin/bash", "-c", command], stdin=subprocess.DEVNULL, start_new_session=True
    )
    try:
        while not os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
            readable, _, _ = select.select([sys.stdin], [], [], 0.05)
            if readable:
                # The host closes the pipe on stop, timeout, or plugin exit.
                break
    finally:
        # The group leader has not been reaped: its PID cannot have been reused.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        code = proc.wait()
    return 128 - code if code < 0 else code


if __name__ == "__main__":
    sys.exit(main())
