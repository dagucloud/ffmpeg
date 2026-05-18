#!/usr/bin/env node
import { spawn } from "node:child_process";
import process from "node:process";

const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = 86400;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 5000;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

function parseParams() {
  const raw = process.env.DAG_PARAMS_JSON;
  if (!raw) {
    throw new ValidationError("DAG_PARAMS_JSON is required");
  }

  let params;
  try {
    params = JSON.parse(raw);
  } catch (error) {
    throw new ValidationError(`DAG_PARAMS_JSON must be valid JSON: ${error.message}`);
  }

  if (params === null || Array.isArray(params) || typeof params !== "object") {
    throw new ValidationError("DAG_PARAMS_JSON must be a JSON object");
  }
  return params;
}

function resolveCommand(value) {
  if (value === undefined || value === null || value === "") {
    return "ffmpeg";
  }
  if (value !== "ffmpeg" && value !== "ffprobe") {
    throw new ValidationError("command must be ffmpeg or ffprobe");
  }
  return value;
}

function resolveArgs(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new ValidationError("args must not be empty");
    }
    return value.map((item, index) => {
      if (typeof item !== "string" || item.length === 0) {
        throw new ValidationError(`args[${index}] must be a non-empty string`);
      }
      return item;
    });
  }

  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError("args must be a non-empty string");
  }

  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new ValidationError(`args JSON array string is invalid: ${error.message}`);
    }
    return resolveArgs(parsed);
  }

  return parseShellArgs(value);
}

function parseShellArgs(value) {
  const args = [];
  let token = "";
  let quote = null;
  let tokenStarted = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        token += char;
      }
      tokenStarted = true;
      continue;
    }

    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === "\\") {
        index += 1;
        if (index >= value.length) {
          throw new ValidationError("args contains a trailing backslash");
        }
        token += value[index];
      } else {
        token += char;
      }
      tokenStarted = true;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      tokenStarted = true;
      continue;
    }

    if (char === "\\") {
      index += 1;
      if (index >= value.length) {
        throw new ValidationError("args contains a trailing backslash");
      }
      token += value[index];
      tokenStarted = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (tokenStarted) {
        args.push(token);
        token = "";
        tokenStarted = false;
      }
      continue;
    }

    token += char;
    tokenStarted = true;
  }

  if (quote) {
    throw new ValidationError(`args contains an unterminated ${quote} quote`);
  }
  if (tokenStarted) {
    args.push(token);
  }
  if (args.length === 0) {
    throw new ValidationError("args must contain at least one argument");
  }
  return args;
}

function resolveString(value, name) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${name} must be a string`);
  }
  return value;
}

function resolveBoolean(value, name, defaultValue) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw new ValidationError(`${name} must be a boolean`);
  }
  return value;
}

function resolveInteger(value, name, defaultValue, min, max) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (!Number.isInteger(value) || typeof value === "boolean") {
    throw new ValidationError(`${name} must be an integer`);
  }
  if (value < min || value > max) {
    throw new ValidationError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function resolveEnv(value) {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") {
      return {};
    }
    if (trimmed.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        throw new ValidationError(`env JSON object string is invalid: ${error.message}`);
      }
      return resolveEnv(parsed);
    }

    const env = {};
    const lines = value.split(/\r?\n/);
    for (const [index, rawLine] of lines.entries()) {
      const line = rawLine.trim();
      if (line === "") {
        continue;
      }
      const separator = line.indexOf("=");
      if (separator <= 0) {
        throw new ValidationError(`env line ${index + 1} must use KEY=value syntax`);
      }
      const key = line.slice(0, separator).trim();
      const item = line.slice(separator + 1);
      if (!key) {
        throw new ValidationError(`env line ${index + 1} contains an empty key`);
      }
      env[key] = item;
    }
    return env;
  }
  if (Array.isArray(value) || typeof value !== "object") {
    throw new ValidationError("env must be a KEY=value string or an object of string values");
  }

  const env = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key) {
      throw new ValidationError("env contains an empty key");
    }
    if (typeof item !== "string") {
      throw new ValidationError(`env.${key} must be a string`);
    }
    env[key] = item;
  }
  return env;
}

function buildArgs(params) {
  const command = resolveCommand(params.command);
  const userArgs = resolveArgs(params.args);
  const hideBanner = resolveBoolean(params.hideBanner, "hideBanner", true);
  const nostdin = resolveBoolean(params.nostdin, "nostdin", true);
  const overwrite = resolveBoolean(params.overwrite, "overwrite", false);

  const args = [];
  if (hideBanner) {
    args.push("-hide_banner");
  }
  if (command === "ffmpeg") {
    if (nostdin) {
      args.push("-nostdin");
    }
    args.push(overwrite ? "-y" : "-n");
  }
  args.push(...userArgs);
  return { command, args };
}

function createCapture(maxBytes) {
  const chunks = [];
  let capturedBytes = 0;
  let truncated = false;

  return {
    append(chunk) {
      if (capturedBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - capturedBytes;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        capturedBytes += remaining;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      capturedBytes += chunk.length;
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
    truncated() {
      return truncated;
    },
  };
}

function durationMs(startedAt) {
  return Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
}

function errorPayload(error) {
  return {
    name: error?.name || "Error",
    message: error?.message || String(error),
    ...(error?.stack ? { stack: error.stack } : {}),
  };
}

function writeOutput(output) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function emptyOutputForError(startedAt, error) {
  return {
    ok: false,
    exitCode: -1,
    command: "ffmpeg",
    args: [],
    stdout: "",
    stderr: "",
    durationMs: durationMs(startedAt),
    timedOut: false,
    truncated: {
      stdout: false,
      stderr: false,
    },
    error: errorPayload(error),
  };
}

async function runCommand(params) {
  const startedAt = process.hrtime.bigint();
  const { command, args } = buildArgs(params);
  const workdir = resolveString(params.workdir, "workdir");
  const timeoutSeconds = resolveInteger(
    params.timeoutSeconds,
    "timeoutSeconds",
    DEFAULT_TIMEOUT_SECONDS,
    1,
    MAX_TIMEOUT_SECONDS,
  );
  const maxOutputBytes = resolveInteger(
    params.maxOutputBytes,
    "maxOutputBytes",
    DEFAULT_MAX_OUTPUT_BYTES,
    1024,
    MAX_OUTPUT_BYTES,
  );
  const extraEnv = resolveEnv(params.env);
  const stdout = createCapture(maxOutputBytes);
  const stderr = createCapture(maxOutputBytes);

  return await new Promise((resolve) => {
    let child;
    let timedOut = false;
    let killTimer;

    const finish = (exitCode, signal, error) => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      const ok = !error && !timedOut && exitCode === 0;
      resolve({
        ok,
        exitCode: typeof exitCode === "number" ? exitCode : -1,
        ...(signal ? { signal } : {}),
        command,
        args,
        stdout: stdout.text(),
        stderr: stderr.text(),
        durationMs: durationMs(startedAt),
        timedOut,
        truncated: {
          stdout: stdout.truncated(),
          stderr: stderr.truncated(),
        },
        ...(error ? { error: errorPayload(error) } : {}),
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null) {
            child.kill("SIGKILL");
          }
        }, KILL_GRACE_MS);
      }
    }, timeoutSeconds * 1000);

    try {
      child = spawn(command, args, {
        cwd: workdir || undefined,
        env: {
          ...process.env,
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(-1, null, error);
      return;
    }

    child.stdout.on("data", (chunk) => {
      stdout.append(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderr.append(chunk);
      process.stderr.write(chunk);
    });

    child.on("error", (error) => {
      finish(-1, null, error);
    });

    child.on("close", (code, signal) => {
      finish(code, signal, null);
    });
  });
}

const startedAt = process.hrtime.bigint();

try {
  const params = parseParams();
  const output = await runCommand(params);
  writeOutput(output);
  if (!output.ok) {
    process.exitCode = output.exitCode > 0 ? output.exitCode : 1;
  }
} catch (error) {
  writeOutput(emptyOutputForError(startedAt, error));
  process.exitCode = 1;
}
