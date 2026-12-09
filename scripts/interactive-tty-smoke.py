"""Real POSIX terminal test: approval -> next request -> queued request. Local HTTP only."""
import json
import errno
import os
import pathlib
import re
import select
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if os.name == 'nt':
    print('SKIP: run this terminal regression on Linux with a real PTY.')
    raise SystemExit(0)
import fcntl
import pty
import struct
import termios

root = pathlib.Path(tempfile.mkdtemp(prefix='deha-tty-'))
home = root / 'home'
home.mkdir()
cli = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent / 'dist/index.js'
timeout_mode = len(sys.argv) > 2 and sys.argv[2] == 'timeout'
received_second = threading.Event()
release_second = threading.Event()
errors = []
requests = []

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(body)
            number = len(requests)
            if number == 1:
                message = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'approval', 'type': 'function', 'function': {'name': 'write_file', 'arguments': json.dumps({'path': str(root / 'fixture.env'), 'content': 'DUMMY_FIXTURE=1\n'})}}]}
            elif number == 2:
                assert (root / 'fixture.env').exists(), 'approval was not accepted'
                message = {'role': 'assistant', 'content': 'FIRST_DONE [STATUS: COMPLETE]'}
            elif number == 3:
                assert 'SECOND_HELD' in json.dumps(body['messages'])
                received_second.set()
                assert release_second.wait(15), 'second request was never released'
                message = {'role': 'assistant', 'content': 'SECOND_DONE [STATUS: COMPLETE]'}
            else:
                assert number == 4 and 'THIRD_QUEUED' in json.dumps(body['messages'])
                message = {'role': 'assistant', 'content': 'THIRD_DONE [STATUS: COMPLETE]'}
            response = json.dumps({'choices': [{'message': message, 'finish_reason': 'tool_calls' if message.get('tool_calls') else 'stop'}], 'usage': {'prompt_tokens': 100, 'completion_tokens': 20}}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(response)))
            self.end_headers()
            self.wfile.write(response)
        except BaseException as error:
            errors.append(str(error))
            try:
                self.send_error(500)
            except OSError:
                pass

server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
env = {**os.environ, 'HOME': str(home), 'USERPROFILE': str(home), 'TERM': 'xterm-256color',
       'DEHA_PROVIDER': 'custom', 'CUSTOM_MODEL': 'tty-fixture', 'CUSTOM_API_KEY': 'dummy', 'CUSTOM_API_URL': f'http://127.0.0.1:{server.server_port}/v1',
       'REDIS_URL': 'redis://127.0.0.1:1', 'OLLAMA_HOST': 'http://127.0.0.1:1', 'CHROMA_URL': 'http://127.0.0.1:1',
       'DEHA_AUTO_START_SERVICES': '0', 'DEHA_MCP_AUTOCONNECT': '0', 'DEHA_CHECK_UPDATES': '0', 'DEHA_APPROVAL_TIMEOUT_MS': '60000', 'DEHA_MAX_CONTEXT_TOKENS': '64000', 'NO_COLOR': '1', 'FORCE_COLOR': '0'}
env['DEHA_SECOND_BRAIN_PATH'] = ''
if timeout_mode:
    env['DEHA_APPROVAL_TIMEOUT_MS'] = '10000'
process = subprocess.Popen(['node', str(cli)], stdin=slave, stdout=slave, stderr=slave, cwd=root, env=env, start_new_session=True)
os.close(slave)
output = ''

def clean():
    return re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', output)

def wait_for(test, label, timeout=8):
    global output
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if test():
            return
        readable, _, _ = select.select([master], [], [], 0.1)
        if readable:
            try:
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                # Linux can close the PTY just before waitpid observes process exit.
                try:
                    process.wait(timeout=max(0.1, deadline - time.monotonic()))
                except subprocess.TimeoutExpired:
                    break
                if test():
                    return
                break
            output += data.decode('utf-8', errors='replace')
        if process.poll() is not None:
            if test():
                return
            break
    raise AssertionError(label + '\n' + clean()[-2500:] + '\nServer errors: ' + str(errors))

try:
    wait_for(lambda: 'DEHA ❯ ' in clean(), 'initial prompt missing')
    os.write(master, b'AUTH_FIRST\r')
    wait_for(lambda: 'HASSAS DOSYA' in clean(), 'approval prompt missing')
    if not timeout_mode:
        os.write(master, b'\x1b[B\r')  # Approve once, preserving unattended timeout semantics.
    wait_for(lambda: 'FIRST_DONE' in clean(), 'first request did not complete', timeout=16 if timeout_mode else 8)
    os.write(master, b'SECOND_HELD\r')
    wait_for(received_second.is_set, 'terminal stopped accepting input after the approval')
    os.write(master, b'THIRD_QUEUED\r')
    wait_for(lambda: 'Sıraya eklendi (#1): THIRD_QUEUED' in clean(), 'second message was not queued while a request was active')
    state = json.loads((root / '.deha/session-buffer.json').read_text())
    assert state['pendingInputs'] == ['THIRD_QUEUED']
    release_second.set()
    wait_for(lambda: 'THIRD_DONE' in clean(), 'queued message was never executed')
    os.write(master, b'/exit\r')
    wait_for(lambda: process.poll() is not None, 'CLI did not exit', timeout=8)
    assert process.returncode == 0 and len(requests) == 4 and not errors
    print(json.dumps({'passed': ['real TTY approval returns stdin to chat', 'next message is accepted', 'additional message queued during an active request', 'pending input persisted', 'queued message executes FIFO'], 'approval_mode': 'unattended timeout' if timeout_mode else 'approve once', 'artifacts': str(root)}, indent=2))
finally:
    release_second.set()
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    os.close(master)
    server.shutdown()
