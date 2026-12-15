import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

// No shell, inherited credentials, global Git hooks or arbitrary executable paths.
export function projectProcess(command: 'git' | 'docker', args: string[], options: {
  cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; signal?: AbortSignal; encoding?: 'base64';
} = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC', 'DOCKER_HOST']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' }, options.env);
    const child = spawn(command, args, { cwd: options.cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let expired = false;
    const stdout = new StringDecoder('utf8');
    const stderr = new StringDecoder('utf8');
    const binary: Buffer[] = []; let binaryBytes = 0;
    const append = (chunk: string) => { output += chunk; if (output.length > 1_000_000) output = output.slice(-1_000_000); };
    child.stdout.on('data', (chunk: Buffer) => {
      if (options.encoding === 'base64') {
        binaryBytes += chunk.length;
        if (binaryBytes > 40_000_000) { child.kill(); return; }
        binary.push(chunk);
      } else append(stdout.write(chunk));
    });
    child.stderr.on('data', (chunk: Buffer) => append(stderr.write(chunk)));
    const stop = () => { expired = true; child.kill(); };
    const timer = setTimeout(stop, options.timeoutMs ?? 30000);
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();
    child.on('error', error => { clearTimeout(timer); options.signal?.removeEventListener('abort', stop); reject(error); });
    child.on('close', code => {
      append(stdout.end()); append(stderr.end());
      clearTimeout(timer); options.signal?.removeEventListener('abort', stop);
      if (options.signal?.aborted) { reject(options.signal.reason); return; }
      resolve({ code: expired || binaryBytes > 40_000_000 ? -1 : code ?? -1, output: options.encoding === 'base64' && code === 0 ? Buffer.concat(binary).toString('base64') : expired ? '命令执行超时。\n' + output : output });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}
