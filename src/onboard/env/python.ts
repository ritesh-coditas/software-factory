import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DepEnv } from "../../schemas/index.ts";
import type { EnvPrepareArgs, EnvProvider, ToolSpec } from "./types.ts";

/** Manifests whose content decides whether an existing venv is still up to date (root of the package dir). */
const MANIFESTS = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "Pipfile.lock", "poetry.lock", "pdm.lock", "uv.lock", "tox.ini", "pytest.ini"];
const MARKER = ".factory-env.json";

type Platform = NodeJS.Platform;

const pathOf = (platform: Platform) => (platform === "win32" ? path.win32 : path.posix);

/** Directory of the venv's executables (`Scripts` on Windows, `bin` elsewhere). */
export function venvBinDir(venvDir: string, platform: Platform = process.platform): string {
  return pathOf(platform).join(venvDir, platform === "win32" ? "Scripts" : "bin");
}

/** The venv's interpreter path. */
export function venvPython(venvDir: string, platform: Platform = process.platform): string {
  return pathOf(platform).join(venvBinDir(venvDir, platform), platform === "win32" ? "python.exe" : "python");
}

/**
 * Env vars that make a command use the venv: `VIRTUAL_ENV` and the venv's bin dir prepended to PATH.
 * The PATH key is emitted under the SAME spelling `baseEnv` uses (`Path` on Windows is the norm): `runShell` merges `extraEnv` over
 * `process.env` as plain objects, so a differently spelled key would become a second PATH variable and the original would win or lose by accident.
 */
export function venvPathVars(venvDir: string, baseEnv: Record<string, string | undefined> = process.env, platform: Platform = process.platform): Record<string, string> {
  const delimiter = platform === "win32" ? ";" : ":";
  const keys = Object.keys(baseEnv).filter((k) => k.toLowerCase() === "path");
  // Prefer a spelling that has a value; the exact-case `PATH`/`Path` first, defaulting to the platform convention.
  const key = keys.find((k) => baseEnv[k]) ?? keys[0] ?? (platform === "win32" ? "Path" : "PATH");
  const existing = baseEnv[key] ?? "";
  const bin = venvBinDir(venvDir, platform);
  return { VIRTUAL_ENV: venvDir, [key]: existing ? `${bin}${delimiter}${existing}` : bin };
}

function slug(relDir: string): string {
  return relDir.replace(/[^A-Za-z0-9._]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
}

function manifestHash(dir: string, setupCmd: string | undefined, stack: string): string {
  const h = createHash("sha256");
  h.update(`stack:${stack}\nsetup:${setupCmd ?? ""}\n`);
  const names = [...MANIFESTS];
  try {
    for (const f of fs.readdirSync(dir)) if (/^requirements.*\.txt$/i.test(f) || /^(?:dev|test|tests|testing)[-_.]?requirements\.txt$/i.test(f)) names.push(f);
    const reqDir = path.join(dir, "requirements");
    if (fs.existsSync(reqDir) && fs.statSync(reqDir).isDirectory()) for (const f of fs.readdirSync(reqDir)) if (f.endsWith(".txt")) names.push(`requirements/${f}`);
  } catch {
    /* unreadable dir: hash what we can */
  }
  for (const n of [...new Set(names)].sort()) {
    try {
      h.update(`file:${n}\n`);
      h.update(fs.readFileSync(path.join(dir, n)));
      h.update("\n");
    } catch {
      /* absent manifest */
    }
  }
  return h.digest("hex");
}

const tailOf = (s: string, n = 800) => s.trim().slice(-n);

function readMarker(venvDir: string): { hash?: string } | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(venvDir, MARKER), "utf8")) as { hash?: string };
  } catch {
    return undefined;
  }
}

function failure(notes: string[]): DepEnv {
  return { kind: "python", vars: {}, links: [], preparedAt: new Date().toISOString(), notes };
}

export const pythonEnvProvider: EnvProvider = {
  handles(stack: string): boolean {
    return stack === "python" || stack.startsWith("python/");
  },

  tools(): ToolSpec[] {
    return [
      { name: "python", check: "python --version", hint: "install Python 3.9 or newer from python.org and make sure `python` is on PATH (open a new terminal afterwards)" },
      { name: "pip", check: "python -m pip --version", hint: "pip is missing for `python`: run `python -m ensurepip --upgrade` or reinstall Python with pip included" },
    ];
  },

  async prepare(args: EnvPrepareArgs): Promise<DepEnv> {
    const notes: string[] = [];
    try {
      const platform = process.platform;
      const repoRoot = path.join(args.dataDir, "repos", args.repoId);
      const rel = slug(args.relDir);
      const venvDir = path.join(repoRoot, rel ? `venv-${rel}` : "venv");
      const cacheRoot = path.join(args.dataDir, "cache");
      fs.mkdirSync(path.join(cacheRoot, "pip"), { recursive: true });

      const vars: Record<string, string> = {
        ...venvPathVars(venvDir, process.env as Record<string, string | undefined>, platform),
        PIP_REQUIRE_VIRTUALENV: "1",
        PIP_CACHE_DIR: path.join(cacheRoot, "pip"),
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      };
      if (args.setupCmd && /poetry/.test(args.setupCmd)) vars.POETRY_CACHE_DIR = path.join(cacheRoot, "poetry");
      if (args.setupCmd && /pipenv/.test(args.setupCmd)) vars.PIPENV_CACHE_DIR = path.join(cacheRoot, "pipenv");

      const hash = manifestHash(args.dir, args.setupCmd, args.stack);
      const py = venvPython(venvDir, platform);
      const marker = readMarker(venvDir);
      const done = (): DepEnv => ({ kind: "python", dir: venvDir, vars, links: [], preparedAt: new Date().toISOString(), notes });

      if (fs.existsSync(py) && marker?.hash === hash) {
        notes.push("reused the existing venv (dependency manifests unchanged)");
        return done();
      }

      if (!fs.existsSync(py)) {
        // Only ever delete inside this repo's data dir.
        const resolved = path.resolve(venvDir);
        if (fs.existsSync(resolved) && resolved.startsWith(path.resolve(repoRoot) + path.sep)) fs.rmSync(resolved, { recursive: true, force: true });
        fs.mkdirSync(repoRoot, { recursive: true });
        const r = await args.run(`python -m venv "${venvDir}"`, args.dir, args.timeoutMs, { PIP_CACHE_DIR: vars.PIP_CACHE_DIR! });
        if (r.code !== 0 || !fs.existsSync(py)) {
          return failure([`creating the venv failed (${r.timedOut ? "timed out" : `exit ${r.code}`}): ${tailOf(r.tail)}`]);
        }
        notes.push(`created venv at ${venvDir}`);
      } else {
        notes.push("dependency manifests changed: re-running the setup command in the existing venv");
      }

      if (args.setupCmd) {
        const r = await args.run(args.setupCmd, args.dir, args.timeoutMs, vars);
        if (r.code !== 0) {
          return failure([`setup \`${args.setupCmd}\` ${r.timedOut ? `timed out after ${args.timeoutMs}ms` : `failed (exit ${r.code})`}: ${tailOf(r.tail)}`]);
        }
        notes.push(`ran setup \`${args.setupCmd}\``);
      } else {
        notes.push("no setup command: the venv has no project dependencies");
      }

      // The test runner must live in the venv: a bare `pip install -e .` rarely pulls pytest in.
      if (args.stack === "python/pytest") {
        const probe = await args.run("python -m pytest --version", args.dir, args.timeoutMs, vars);
        if (probe.code !== 0) {
          const r = await args.run("python -m pip install pytest", args.dir, args.timeoutMs, vars);
          if (r.code !== 0) return failure([`pytest is not installed in the venv and \`python -m pip install pytest\` failed (${r.timedOut ? "timed out" : `exit ${r.code}`}): ${tailOf(r.tail)}`]);
          notes.push("installed pytest into the venv (the project does not declare it)");
        }
      }

      fs.writeFileSync(path.join(venvDir, MARKER), JSON.stringify({ hash, stack: args.stack, setupCmd: args.setupCmd ?? null, preparedAt: new Date().toISOString() }) + "\n");
      return done();
    } catch (e) {
      return failure([`python env preparation threw: ${(e as Error).message}`]);
    }
  },
};
