import { spawn } from 'child_process';
import crypto from 'crypto';

const DEFAULT_TIMEOUT_MS = Number(process.env.SANDBOX_TIMEOUT_MS) || 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CONCURRENT_EXECUTIONS = Number(process.env.SANDBOX_MAX_CONCURRENT) || 4;
const PYTHON_IMAGE = process.env.SANDBOX_PYTHON_IMAGE || 'python:3.13-alpine';
const NODE_IMAGE = process.env.SANDBOX_NODE_IMAGE || 'node:22-alpine';

let activeExecutions = 0;

const SUPPORTED_RUNTIMES = {
  python: {
    label: 'Python 3 (Docker Sandbox)',
    image: PYTHON_IMAGE,
    cmd: ['python3', '-I', '-']
  },
  javascript: {
    label: 'Node.js (Docker Sandbox)',
    image: NODE_IMAGE,
    cmd: ['node', '-']
  }
};

export function getSupportedLanguages() {
  return Object.keys(SUPPORTED_RUNTIMES);
}

export function getActiveExecutions() {
  return activeExecutions;
}

function isDockerEnabled() {
  return String(process.env.SANDBOX_DOCKER ?? 'true').toLowerCase() !== 'false';
}

function forceKillContainer(containerName) {
  const killer = spawn('docker', ['kill', containerName], { stdio: 'ignore' });
  killer.on('error', () => {});
}

export function runInSandbox({ code, language }) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const lang = (language || '').toLowerCase();
    const runtime = SUPPORTED_RUNTIMES[lang];

    if (!runtime) {
      return resolve({
        status: 400,
        logs: [
          `Execution Unavailable for "${lang || 'unknown'}"`,
          `----------------------------------------`,
          `[stderr]: Sandbox execution currently supports: ${getSupportedLanguages().join(', ')}.`
        ],
        error: `Unsupported execution language: ${lang || 'unknown'}`,
        durationMs: Date.now() - startTime
      });
    }

    if (!isDockerEnabled()) {
      return resolve({
        status: 503,
        logs: [
          `${runtime.label}`,
          `----------------------------------------`,
          `[stderr]: Code execution sandbox is disabled (SANDBOX_DOCKER=false). Host execution is not permitted.`
        ],
        error: 'Sandbox execution disabled',
        durationMs: Date.now() - startTime
      });
    }

    if (activeExecutions >= MAX_CONCURRENT_EXECUTIONS) {
      return resolve({
        status: 503,
        logs: [
          `${runtime.label}`,
          `----------------------------------------`,
          `[stderr]: Sandbox is busy (${activeExecutions}/${MAX_CONCURRENT_EXECUTIONS} concurrent executions active). Please retry shortly.`
        ],
        error: 'Sandbox concurrency limit reached',
        durationMs: Date.now() - startTime
      });
    }

    activeExecutions += 1;

    const containerName = `collab-exec-${crypto.randomUUID()}`;
    const args = [
      'run',
      '--rm',
      '-i',
      '--pull=never',
      '--name', containerName,
      '--network=none',
      '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=64',
      '--memory=128m',
      '--memory-swap=128m',
      '--cpus=0.5',
      '--user=65534:65534',
      '--workdir=/tmp',
      runtime.image,
      ...runtime.cmd
    ];

    let stdout = '';
    let stderr = '';
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      activeExecutions = Math.max(0, activeExecutions - 1);
      clearTimeout(timer);
      resolve(payload);
    };

    const child = spawn('docker', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      forceKillContainer(containerName);
      try {
        child.kill('SIGKILL');
      } catch (_) {}
    }, DEFAULT_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
      } else {
        outputTruncated = true;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf-8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
      } else {
        outputTruncated = true;
      }
    });

    child.on('error', (err) => {
      const durationMs = Date.now() - startTime;
      return finish({
        status: 503,
        logs: [
          runtime.label,
          '----------------------------------------',
          `[stderr]: Docker sandbox unavailable (${err.message}). Host execution is disabled for security.`
        ],
        error: 'Docker sandbox unavailable',
        durationMs
      });
    });

    child.on('close', (exitCode) => {
      const durationMs = Date.now() - startTime;
      const logs = [runtime.label, '----------------------------------------'];

      // Detect missing Docker image or daemon unreachable from docker CLI stderr
      const missingImage = /Unable to find image|No such image|manifest for .* not found|pull access denied/i.test(stderr);
      const daemonDown = /Cannot connect to the Docker daemon|Is the docker daemon running/i.test(stderr);
      if (exitCode === 125 && (missingImage || daemonDown)) {
        logs.push(
          `[stderr]: Sandbox image/daemon unavailable: ${stderr.trim().split('\n')[0]}`,
          missingImage ? `[stderr]: Run: docker pull ${runtime.image}` : '[stderr]: Ensure Docker daemon is running.'
        );
        return finish({
          status: 503,
          logs,
          error: missingImage ? `Sandbox image not pulled (${runtime.image})` : 'Docker daemon unavailable',
          durationMs
        });
      }

      if (stdout) {
        stdout.split('\n').forEach((line) => {
          if (line.length > 0) logs.push(`[stdout]: ${line}`);
        });
      }
      if (stderr) {
        stderr.split('\n').forEach((line) => {
          if (line.length > 0) logs.push(`[stderr]: ${line}`);
        });
      }
      if (outputTruncated) {
        logs.push('[stderr]: Output truncated at 64KB limit.');
      }
      if (timedOut) {
        logs.push(`[stderr]: Execution timed out after ${DEFAULT_TIMEOUT_MS}ms and container was terminated.`);
      } else if (!stdout && !stderr && exitCode === 0) {
        logs.push('[stdout]: Script executed successfully with exit code 0 (no output).');
      }

      const error = timedOut
        ? `Execution timed out (${DEFAULT_TIMEOUT_MS}ms)`
        : exitCode !== 0
          ? `Process exited with code ${exitCode}`
          : null;

      return finish({
        status: 200,
        logs,
        error,
        durationMs
      });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(code, 'utf-8');
  });
}
