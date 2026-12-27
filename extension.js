import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_async');
Gio._promisify(Gio.File.prototype, 'make_directory_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

const REFRESH_SEC = 60;
const CLAUDE_TTL_MS = 15 * 60 * 1000;
const CODEX_TTL_MS = 15 * 60 * 1000;
const HTTP_TIMEOUT_SEC = 15;
const CSWAP_TIMEOUT_SEC = 20;
const CSWAP_SWITCH_TIMEOUT_SEC = 60;
const VERSION_TIMEOUT_SEC = 20;
const UPDATE_TIMEOUT_SEC = 10 * 60;
const VERSION_RECHECK_MS = 10 * 60 * 1000;
const WAITING = 'Waiting…';
const TMP_IDLE_HOURS = 18;
const TMP_TIMEOUT_SEC = 60;
const CONFIRM_DELAY_MS = 500;
const CIRCLE_API = 'https://circleci.com/api/v2';
// How far back to look for running builds.
const CIRCLE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// A finished pipeline can run again (`Rerun workflow`), so it is still checked, less often.
const CIRCLE_RECHECK_MS = 5 * 60 * 1000;
// For what rarely changes: the organizations and how long workflows usually take.
const CIRCLE_SLOW_TTL_MS = 60 * 60 * 1000;

const HOME = GLib.get_home_dir();
// Used until CONFIG_PATH exists, and the initial contents of that file. The CircleCI
// section of the menu stays hidden while the token is empty. Tool commands are an argv array, or a string run through `sh -c`. `version` output is
// scanned for the first semver-looking token unless `versionPattern` (a regex whose
// first group is the version) says otherwise.
const DEFAULT_CONFIG = {
    circleci: { token: '' },
    tools: [
        { name: 'Claude Code', update: ['claude', 'update'], version: ['claude', '--version'] },
        {
            // Queried through npm because its global bin dir is often missing from
            // the shell's PATH, while npm itself lives in /usr/bin. The pattern is
            // needed because the output starts with the install path, which can
            // itself contain a version (nvm: .../node/v22.15.0/lib).
            name: 'Codex',
            update: ['npm', 'install', '-g', '@openai/codex@latest'],
            version: ['npm', 'ls', '-g', '--depth=0', '@openai/codex'],
            versionPattern: '@openai/codex@(\\S+)',
        },
        { name: 'cswap', update: ['uv', 'tool', 'upgrade', 'claude-swap'], version: ['cswap', '--version'] },
        {
            name: 'RTK',
            // Download fully before running: in `curl | sh` a failed or truncated
            // download still exits 0 (or runs a partial script).
            update: 's=$(curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh) && ' +
                'printf "%s\\n" "$s" | sh',
            version: ['rtk', '--version'],
        },
    ],
};
const DEFAULT_CONFIG_TEXT = `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`;
const CONFIG_PATH = GLib.build_filenamev([
    GLib.get_user_config_dir(), 'coding-agent-quota', 'config.json',
]);
const CACHE_DIR = GLib.build_filenamev([
    GLib.get_user_cache_dir(), 'coding-agent-quota',
]);
const CLAUDE_CACHE_PATH = GLib.build_filenamev([CACHE_DIR, 'claude_usage.json']);
const CODEX_CACHE_PATH = GLib.build_filenamev([CACHE_DIR, 'codex_usage.json']);

const BAR_WIDTH = 180;
const PANEL_ICON_PX = 14;
const HEADER_ICON_PX = 18;

// Legacy top-level window keys (responses without a `limits` array, e.g. old
// cached payloads). Unknown keys fall through to the raw key so new
// server-side windows still surface (extension.js never crashes on them).
const KNOWN_WINDOWS = {
    five_hour:            '5 hours',
    seven_day:            'Weekly',
    seven_day_opus:       'Weekly · Opus',
    seven_day_sonnet:     'Weekly · Sonnet',
    seven_day_oauth_apps: 'Weekly · OAuth apps',
    seven_day_cowork:     'Weekly · Cowork',
};

// `limits[].kind` → display label; scoped limits get their scope name appended.
const KNOWN_LIMIT_KINDS = {
    session:       '5 hours',
    weekly_all:    'Weekly',
    weekly_scoped: 'Weekly',
};

let _claudeBackoffUntil = 0;
let _codexBackoffUntil = 0;
// What is known about the CircleCI builds; see getCircleBuilds.
let _circle = null;
// Set until the `cswap switch` process exits, even if nobody waits for it any more.
let _switchProcess = null;

// ---------- async file helpers ----------

async function readText(path) {
    try {
        const f = Gio.File.new_for_path(path);
        const [contents] = await f.load_contents_async(null);
        return new TextDecoder().decode(contents);
    } catch {
        return null;
    }
}

async function writeText(path, text) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        const f = Gio.File.new_for_path(path);
        const data = new TextEncoder().encode(text);
        await f.replace_contents_async(data, null, false, Gio.FileCreateFlags.PRIVATE, null);
    } catch (e) {
        console.error(`coding-agent-quota: writeText ${path} failed: ${e}`);
    }
}

async function loadJson(path) {
    const text = await readText(path);
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function saveUsageCache(path, usage) {
    return writeText(path, JSON.stringify({ fetched_at: Date.now(), usage }));
}

// Shared Soup response handler: resolves parsed JSON on 200, rejects with an
// Error otherwise; 429 responses carry `retryAfterMs` for backoff handling.
function sendJsonRequest(session, msg) {
    return new Promise((resolve, reject) => {
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (_, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                const status = msg.status_code;
                if (status !== 200) {
                    const err = new Error(`HTTP ${status}`);
                    err.status = status;
                    if (status === 429) {
                        let retryAfter = null;
                        try {
                            retryAfter = msg.response_headers?.get_one('Retry-After');
                        } catch {}
                        const ms = parseRetryAfter(retryAfter);
                        err.retryAfterMs = ms != null ? ms : 5 * 60 * 1000;
                    }
                    reject(err);
                    return;
                }
                const text = new TextDecoder().decode(bytes.get_data());
                resolve(JSON.parse(text));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ---------- Claude Code data ----------

function parseCswapList(text) {
    const list = JSON.parse(text);
    if (list?.schemaVersion !== 1 || !Array.isArray(list.accounts) ||
        !list.accounts.length || !list.accounts.every(a => Number.isInteger(a?.number) && a.number > 0))
        return null;

    const activeNumber = list.activeAccountNumber ?? list.accounts.find(a => a.active === true)?.number;
    return list.accounts.map(account => {
        const usage = account.usage ?? account.lastGoodUsage;
        const windows = [['5 hours', usage?.fiveHour], ['Weekly', usage?.sevenDay]];
        if (Array.isArray(usage?.scoped)) {
            for (const w of usage.scoped)
                windows.push([w?.name ? `Weekly · ${w.name}` : 'Weekly · model', w]);
        }
        const rows = windows.filter(([, w]) => Number.isFinite(w?.pct));
        const status = typeof account.usageStatus === 'string' ? account.usageStatus : 'unavailable';
        return {
            number: account.number,
            email: account.email,
            organizationUuid: account.organizationUuid,
            name: account.alias || account.email || `Account ${account.number}`,
            active: account.number === activeNumber,
            disabled: account.disabled === true,
            plan: account.plan?.label,
            fetchedAt: Date.parse(account.usage ? account.usageFetchedAt : account.lastGoodFetchedAt),
            status,
            rows,
            percent: rows.length ? Math.max(...rows.map(([, w]) => w.pct)) : null,
            spend: usage?.spend,
        };
    });
}

// GNOME Shell's PATH can omit the user bin directory used by pipx and uv.
function cswapPath() {
    return GLib.find_program_in_path('cswap') ?? `${HOME}/.local/bin/cswap`;
}

// Cancelling or timing out only stops waiting: `cswap list` may be saving a
// refreshed login, so it is never killed.
async function readCswapAccounts(cancellable) {
    let process;
    let timeoutId;
    try {
        process = Gio.Subprocess.new([cswapPath(), 'list', '--json'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CSWAP_TIMEOUT_SEC, () => {
            timeoutId = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        const [stdout] = await process.communicate_utf8_async(null, cancellable);
        return process.get_successful() ? parseCswapList(stdout) : null;
    } catch {
        // Optional source: missing executable, failed command, or unusable JSON.
        return null;
    } finally {
        if (timeoutId) GLib.Source.remove(timeoutId);
    }
}

function sameCswapAccount(a, b) {
    return a.email === b.email && a.organizationUuid === b.organizationUuid;
}

// Resolves to cswap's result message and rejects with its error message. The
// process is never killed, not even on timeout or indicator teardown: it may be
// halfway through rewriting the live credentials.
async function switchCswapAccount(account, cancellable) {
    // Slot numbers can be reassigned (`cswap swap`, `cswap move`) after the menu
    // was drawn, so look up the slot that holds the chosen account now.
    const matches = (await readCswapAccounts(cancellable))?.filter(a => sameCswapAccount(a, account)) ?? [];
    const target = matches.find(a => a.number === account.number) ??
        (matches.length === 1 ? matches[0] : null);
    if (!target || cancellable.is_cancelled())
        throw new Error(`Could not confirm the slot of ${account.name}`);
    if (_switchProcess) throw new Error('Another switch is still running');
    const process = Gio.Subprocess.new([cswapPath(), 'switch', String(target.number), '--json'],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    _switchProcess = process;
    process.wait_async(null).catch(() => {}).finally(() => {
        _switchProcess = null;
    });
    let timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CSWAP_SWITCH_TIMEOUT_SEC, () => {
        timeoutId = 0;
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    let stdout;
    try {
        [stdout] = await process.communicate_utf8_async(null, cancellable);
    } catch (e) {
        throw cancellable.is_cancelled() ? new Error('cswap did not respond in time') : e;
    } finally {
        if (timeoutId) GLib.Source.remove(timeoutId);
    }
    let result = null;
    try {
        result = JSON.parse(stdout);
    } catch {}
    if (!process.get_successful() || !result || result.error)
        throw new Error(result?.error?.message ?? 'cswap returned no usable result');
    // The slot can still change between the lookup and the switch.
    if (result.to?.email && account.email && result.to.email !== account.email)
        throw new Error(`Switched to ${result.to.email} instead of ${account.name}`);
    return [result.message, ...result.warnings ?? []].filter(Boolean).join('\n');
}

async function loadClaudeOauth() {
    return (await loadJson(`${HOME}/.claude/.credentials.json`))?.claudeAiOauth ?? null;
}

function fetchClaudeUsage(token, session) {
    const msg = Soup.Message.new('GET', 'https://api.anthropic.com/api/oauth/usage');
    msg.request_headers.append('Authorization', `Bearer ${token}`);
    msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
    msg.request_headers.append('Content-Type', 'application/json');
    msg.request_headers.append('User-Agent', 'coding-agent-quota/0.2');
    return sendJsonRequest(session, msg);
}

async function getClaudeUsage(session, force = false) {
    const cache = await loadJson(CLAUDE_CACHE_PATH);
    const now = Date.now();
    const oauth = await loadClaudeOauth();

    const cacheHit = msg => cache?.usage ? {
        usage: cache.usage, fetchedAt: cache.fetched_at,
        fromCache: true, oauth, ...(msg ? { fetchError: msg } : {}),
    } : null;

    if (!force && cache?.usage && now - cache.fetched_at < CLAUDE_TTL_MS) {
        return cacheHit(null);
    }

    if (!oauth?.accessToken) return { notConfigured: true };

    if (oauth.expiresAt && now > oauth.expiresAt) {
        const msg = 'token expired — run `claude` to refresh';
        const hit = cacheHit(msg);
        if (hit) return hit;
        throw new Error(msg);
    }

    if (now < _claudeBackoffUntil) {
        const msg = `rate-limited until ${fmtTime(new Date(_claudeBackoffUntil))}`;
        const hit = cacheHit(msg);
        if (hit) return hit;
        throw new Error(msg);
    }

    try {
        const usage = await fetchClaudeUsage(oauth.accessToken, session);
        await saveUsageCache(CLAUDE_CACHE_PATH, usage);
        return { usage, fetchedAt: Date.now(), fromCache: false, oauth };
    } catch (e) {
        if (e.retryAfterMs != null) {
            _claudeBackoffUntil = Date.now() + e.retryAfterMs;
        }
        const hit = cacheHit(e.message ?? String(e));
        if (hit) return hit;
        throw e;
    }
}

// ---------- Codex data ----------

// Codex ≥ 0.145 no longer logs `token_count`/`rate_limits` events into session
// JSONL files; usage now comes from the same backend endpoint the CLI itself
// queries. Auth is the ChatGPT OAuth token that `codex` maintains in auth.json.

// JWT payloads are base64url without padding; GLib.base64_decode wants
// standard base64. Returns the `exp` claim in ms, or null if undecodable.
function jwtExpMs(token) {
    try {
        const part = token.split('.')[1];
        const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
            .padEnd(part.length + (4 - part.length % 4) % 4, '=');
        const claims = JSON.parse(new TextDecoder().decode(GLib.base64_decode(b64)));
        return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
    } catch {
        return null;
    }
}

// null when Codex is not logged in via ChatGPT (missing file or API-key-only
// auth) — there are no rate-limit windows to show in that mode.
async function loadCodexAuth() {
    const tokens = (await loadJson(`${HOME}/.codex/auth.json`))?.tokens;
    if (!tokens?.access_token) return null;
    return {
        accessToken: tokens.access_token,
        accountId: tokens.account_id ?? null,
        expiresAt: jwtExpMs(tokens.access_token),
    };
}

function fetchCodexUsage(auth, session) {
    const msg = Soup.Message.new('GET', 'https://chatgpt.com/backend-api/codex/usage');
    msg.request_headers.append('Authorization', `Bearer ${auth.accessToken}`);
    if (auth.accountId)
        msg.request_headers.append('chatgpt-account-id', auth.accountId);
    // chatgpt.com sits behind Cloudflare, which 403s requests without a UA.
    msg.request_headers.append('User-Agent', 'coding-agent-quota/0.2');
    msg.request_headers.append('Accept', 'application/json');
    return sendJsonRequest(session, msg);
}

async function getCodexUsage(session, force = false) {
    const cache = await loadJson(CODEX_CACHE_PATH);
    const now = Date.now();

    const cacheHit = msg => cache?.usage ? {
        usage: cache.usage, fetchedAt: cache.fetched_at,
        fromCache: true, ...(msg ? { fetchError: msg } : {}),
    } : null;

    if (!force && cache?.usage && now - cache.fetched_at < CODEX_TTL_MS) {
        return cacheHit(null);
    }

    const auth = await loadCodexAuth();
    if (!auth) return { notConfigured: true };

    if (auth.expiresAt && now > auth.expiresAt) {
        const msg = 'token expired — run `codex` to refresh';
        const hit = cacheHit(msg);
        if (hit) return hit;
        throw new Error(msg);
    }

    if (now < _codexBackoffUntil) {
        const msg = `rate-limited until ${fmtTime(new Date(_codexBackoffUntil))}`;
        const hit = cacheHit(msg);
        if (hit) return hit;
        throw new Error(msg);
    }

    try {
        const usage = await fetchCodexUsage(auth, session);
        await saveUsageCache(CODEX_CACHE_PATH, usage);
        return { usage, fetchedAt: Date.now(), fromCache: false };
    } catch (e) {
        if (e.retryAfterMs != null) {
            _codexBackoffUntil = Date.now() + e.retryAfterMs;
        }
        const hit = cacheHit(e.message ?? String(e));
        if (hit) return hit;
        throw e;
    }
}

// ---------- CircleCI data ----------

// Median duration of the last successful runs of a workflow, or null without any.
async function getCircleTypicalMs(state, get, slug, workflow, branch) {
    const path = `/insights/${slug}/workflows/${encodeURIComponent(workflow)}?all-branches=true`;
    let known = state.runs.get(path);
    if (!known || Date.now() - known.at >= CIRCLE_SLOW_TTL_MS) {
        try {
            const { items } = await get(path);
            known = { at: Date.now(), runs: items.filter(r => r.status === 'success') };
            state.runs.set(path, known);
        } catch {
            // The build is worth showing without an estimate too.
        }
    }
    const runs = known?.runs ?? [];
    // Branches can differ a lot, for example when only one of them deploys.
    const sameBranch = runs.filter(r => r.branch === branch);
    const sample = (sameBranch.length >= 3 ? sameBranch : runs).slice(0, 10)
        .map(r => r.duration).sort((a, b) => a - b);
    return sample.length ? sample[Math.floor(sample.length / 2)] * 1000 : null;
}

// Workflows running now in the projects that the owner of the token follows, or null
// without a token. Kept in memory only: a cached list would be wrong within minutes.
async function getCircleBuilds(session, force = false) {
    const token = (await loadJson(CONFIG_PATH))?.circleci?.token?.trim?.();
    if (!token) {
        _circle = null;
        return null;
    }
    if (_circle?.token !== token) {
        _circle = {
            token, orgs: [], orgsAt: 0, backoffUntil: 0, builds: [],
            finishedAt: new Map(), // pipeline id → when it was last seen without open workflows
            runs: new Map(),
        };
    }
    const state = _circle;
    const now = Date.now();
    if (now < state.backoffUntil) {
        return { builds: state.builds, error: `rate-limited until ${fmtTime(new Date(state.backoffUntil))}` };
    }

    const get = path => {
        const msg = Soup.Message.new('GET', CIRCLE_API + path);
        msg.request_headers.append('Circle-Token', token);
        msg.request_headers.append('User-Agent', 'coding-agent-quota/0.2');
        return sendJsonRequest(session, msg);
    };
    const getPipelines = async org => {
        try {
            return (await get(`/pipeline?org-slug=${encodeURIComponent(org)}`)).items;
        } catch (e) {
            // The list of organizations includes those that do not use CircleCI.
            if (e.status === 403 || e.status === 404) return [];
            throw e;
        }
    };
    const getRunning = async pipeline => {
        if (!force && now - (state.finishedAt.get(pipeline.id) ?? 0) < CIRCLE_RECHECK_MS) return [];
        const { items } = await get(`/pipeline/${pipeline.id}/workflow`);
        // Right after a push there are no workflows yet. Later, it means that none apply.
        const open = items.length
            ? items.some(w => !w.stopped_at)
            : now - Date.parse(pipeline.created_at) < CIRCLE_RECHECK_MS;
        if (open) state.finishedAt.delete(pipeline.id);
        else state.finishedAt.set(pipeline.id, now);

        const { project_slug: slug, vcs } = pipeline;
        const branch = vcs?.branch ?? vcs?.tag;
        // `failing`: a job has failed and others are still running.
        const running = items.filter(w => w.status === 'running' || w.status === 'failing');
        return Promise.all(running.map(async w => ({
            name: (vcs?.target_repository_url ?? slug).split('/').pop(),
            branch,
            workflow: w.name,
            startedAt: Date.parse(w.created_at),
            typicalMs: await getCircleTypicalMs(state, get, slug, w.name, branch),
            failing: w.status === 'failing',
        })));
    };

    const tokenProblem = error => {
        state.builds = [];
        state.orgsAt = 0;
        return { builds: [], tokenProblem: true, error };
    };

    try {
        if (force || now - state.orgsAt >= CIRCLE_SLOW_TTL_MS) {
            state.orgs = (await get('/me/collaborations')).map(o => o.slug);
            state.orgsAt = now;
        }
        // Signing up by email and logging in with GitHub can create two accounts.
        if (!state.orgs.length) return tokenProblem('no organizations — wrong CircleCI account?');
        const pipelines = (await Promise.all(state.orgs.map(getPipelines))).flat()
            .filter(p => p.state !== 'errored' && now - Date.parse(p.created_at) < CIRCLE_MAX_AGE_MS);
        const ids = new Set(pipelines.map(p => p.id));
        for (const id of state.finishedAt.keys())
            if (!ids.has(id)) state.finishedAt.delete(id);
        state.builds = (await Promise.all(pipelines.map(getRunning))).flat()
            .sort((a, b) => circleEnd(a) - circleEnd(b) || a.startedAt - b.startedAt);
        return { builds: state.builds };
    } catch (e) {
        if (e.retryAfterMs != null) state.backoffUntil = Date.now() + e.retryAfterMs;
        if (e.status === 401) return tokenProblem('token rejected — check circleci.token in config.json');
        return { builds: state.builds, error: e.message ?? String(e) };
    }
}

// When a build should finish. Builds without an estimate come last.
function circleEnd(build) {
    return build.typicalMs == null ? Number.MAX_VALUE : build.startedAt + build.typicalMs;
}

// ---------- formatters ----------

function fmtCircleBuild(build, now) {
    const elapsed = Math.max(0, now - build.startedAt);
    const running = `running ${fmtAge(elapsed)}`;
    if (build.typicalMs == null) {
        return {
            left: 'running', percent: null,
            detail: `${build.workflow} · ${running} · no earlier runs to compare`,
        };
    }
    const left = build.typicalMs - elapsed;
    const usually = `usually ${fmtAge(build.typicalMs)}`;
    if (left > 0) {
        return {
            left: `~${fmtMinutesLeft(left)} left`, percent: 100 * elapsed / build.typicalMs,
            detail: `${build.workflow} · done about ${fmtTime(new Date(circleEnd(build)))} · ${usually}`,
        };
    }
    return {
        left: left > -60_000 ? 'any moment' : `${fmtDur(-left)} over`, percent: 100,
        detail: `${build.workflow} · ${running} · ${usually}`,
    };
}

// The next build to finish, which getCircleBuilds puts first, and how many more are running.
function fmtCirclePanel(builds, now) {
    const [next] = builds;
    const left = circleEnd(next) - now;
    const text = next.typicalMs == null ? '…' : left > 0 ? fmtMinutesLeft(left) : 'soon';
    return builds.length > 1 ? `${text} +${builds.length - 1}` : text;
}

// Rounds up, so that the last minute does not read as 0m.
function fmtMinutesLeft(ms) {
    return fmtDur(Math.ceil(ms / 60_000) * 60_000);
}

function fmtDur(ms) {
    if (ms <= 0) return 'now';
    const totalMin = Math.floor(ms / 60000);
    if (totalMin < 60) return `${totalMin}m`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h < 24) return `${h}h ${m}m`;
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h`;
}

function fmtTime(d) {
    const pad = n => String(n).padStart(2, '0');
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (sameDay) return t;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${t}`;
}

function fmtAge(ms) {
    if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
    if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h${Math.floor((ms % 3_600_000) / 60_000)}m`;
    return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

function parseRetryAfter(value) {
    if (!value) return null;
    const trimmed = value.trim();
    const n = parseInt(trimmed, 10);
    if (!isNaN(n) && String(n) === trimmed) return n * 1000;
    const date = new Date(trimmed);
    if (!isNaN(date.getTime())) return Math.max(0, date.getTime() - Date.now());
    return null;
}

function severityClass(pct, prefix) {
    if (pct >= 80) return `${prefix}-danger`;
    if (pct >= 50) return `${prefix}-warn`;
    return `${prefix}-ok`;
}

function pct(v) {
    return v == null ? '?' : `${v.toFixed(0)}%`;
}

function windowLabel(key) {
    return KNOWN_WINDOWS[key] ?? key.replace(/_/g, ' ');
}

function claudeLimitLabel(limit) {
    let label = KNOWN_LIMIT_KINDS[limit.kind] ??
        (limit.kind ? limit.kind.replace(/_/g, ' ') : 'limit');
    const scope = limit.scope?.model?.display_name ?? limit.scope?.surface;
    if (scope) label += ` · ${scope}`;
    else if (limit.kind === 'weekly_scoped') label += ' · model';
    return label;
}

// Codex windows are plan-dependent (e.g. prolite has a weekly primary and no
// secondary), so the label derives from the window length, not its position.
function codexWindowLabel(w) {
    const secs = w.limit_window_seconds ?? 0;
    if (secs === 5 * 3600) return '5 hours';
    if (secs === 7 * 24 * 3600) return 'Weekly';
    if (secs > 0) {
        const h = Math.round(secs / 3600);
        return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
    }
    return 'Usage';
}

function codexResetDate(w, nowMs) {
    if (w.reset_at) return new Date(w.reset_at * 1000);
    if (w.reset_after_seconds != null) return new Date(nowMs + w.reset_after_seconds * 1000);
    return null;
}

// `model` from ~/.claude/settings.json: an alias (`opus`, `opus[1m]`, `opusplan`)
// or a full id (`claude-opus-5-5`). Unset means Claude Code's default model.
function fmtClaudeModel(model) {
    if (typeof model !== 'string' || !model.trim()) return 'Default';
    const cap = w => w.charAt(0).toUpperCase() + w.slice(1);
    const id = model.trim().match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|\[|$)/i);
    const suffix = /\[1m\]$/i.test(model) ? ' 1M' : '';
    if (id) return `${cap(id[1])} ${id[2]}${id[3] ? `.${id[3]}` : ''}${suffix}`;
    return cap(model.trim().replace(/\[1m\]$/i, '').replace(/plan$/i, ' Plan')) + suffix;
}

function fmtCodexPlan(planType) {
    if (!planType) return '';
    return planType[0].toUpperCase() + planType.slice(1);
}

function fmtPlan(oauth) {
    if (!oauth) return '';
    // rateLimitTier examples: "default_claude_max_20x", "claude_pro"
    const tier = oauth.rateLimitTier;
    if (tier) {
        const m = tier.match(/claude[_-](.+)$/i);
        if (m) return m[1].replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }
    const sub = oauth.subscriptionType;
    if (sub) return sub[0].toUpperCase() + sub.slice(1);
    return '';
}

// ---------- visual builders (no `this`) ----------

function makeVerticalBox(styleClass) {
    const box = new St.BoxLayout({ style_class: styleClass });
    // St.BoxLayout's direction property changed in Shell 48. Its Clutter
    // layout manager exposes orientation across all supported versions.
    box.layout_manager.orientation = Clutter.Orientation.VERTICAL;
    return box;
}

// `severity: false` for bars where nearly full is not a problem.
function makeProgressBar(percent, { severity = true } = {}) {
    const track = new St.BoxLayout({
        style_class: 'tokens-bar-track',
        // Otherwise the track grows with the row, while the fill is sized for BAR_WIDTH.
        x_align: Clutter.ActorAlign.START,
    });
    track.set_width(BAR_WIDTH);
    const fill = new St.Widget({ style_class: 'tokens-bar-fill' });
    const fillW = Math.max(2, Math.min(BAR_WIDTH, Math.round(BAR_WIDTH * percent / 100)));
    fill.set_width(fillW);
    if (!severity) fill.add_style_class_name('tokens-bar-fill-neutral');
    else if (percent >= 80) fill.add_style_class_name('tokens-bar-fill-danger');
    else if (percent >= 50) fill.add_style_class_name('tokens-bar-fill-warn');
    track.add_child(fill);
    return track;
}

function makeWindowRow(label, utilization, resetDate, now) {
    const row = makeVerticalBox('tokens-window-row');

    const top = new St.BoxLayout({ style_class: 'tokens-window-row-top' });
    top.add_child(new St.Label({
        text: label,
        style_class: 'tokens-window-label',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    const pctLabel = new St.Label({
        text: `${utilization.toFixed(1)}%`,
        style_class: 'tokens-window-pct',
        y_align: Clutter.ActorAlign.CENTER,
    });
    pctLabel.add_style_class_name(severityClass(utilization, 'tokens-panel-pct'));
    top.add_child(pctLabel);
    row.add_child(top);

    row.add_child(makeProgressBar(utilization));

    if (resetDate) {
        row.add_child(new St.Label({
            text: `resets ${fmtTime(resetDate)} · in ${fmtDur(resetDate.getTime() - now)}`,
            style_class: 'tokens-window-reset',
        }));
    }
    return row;
}

function makeBuildRow(build, now) {
    const { left, percent, detail } = fmtCircleBuild(build, now);
    const row = makeVerticalBox('tokens-window-row');
    const top = new St.BoxLayout({ style_class: 'tokens-window-row-top' });
    top.add_child(new St.Label({
        text: [build.name, build.branch].filter(Boolean).join(' · '),
        style_class: 'tokens-window-label tokens-build-name',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    if (build.failing) top.add_child(new St.Label({ text: 'failing', style_class: 'tokens-warn' }));
    top.add_child(new St.Label({
        text: left, style_class: 'tokens-window-pct', y_align: Clutter.ActorAlign.CENTER,
    }));
    row.add_child(top);
    if (percent != null) row.add_child(makeProgressBar(percent, { severity: false }));
    row.add_child(new St.Label({ text: detail, style_class: 'tokens-window-reset' }));
    return row;
}

function makeServiceHeader(iconWidget, name, metaText) {
    const box = new St.BoxLayout({ style_class: 'tokens-svc-header' });
    box.add_child(iconWidget);
    box.add_child(new St.Label({
        text: name,
        style_class: 'tokens-svc-header-name',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    if (metaText) {
        box.add_child(new St.Label({
            text: metaText,
            style_class: 'tokens-svc-header-meta',
            y_align: Clutter.ActorAlign.CENTER,
        }));
    }
    return box;
}

function addCustomItem(section, child) {
    const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
    item.add_child(child);
    section.addMenuItem(item);
}

// Moving through a menu with the keyboard does not scroll it.
function scrollTo(scrollView, actor) {
    const adjustment = scrollView.vadjustment ?? scrollView.vscroll.adjustment;
    const top = actor.get_transformed_position()[1] - scrollView.get_transformed_position()[1];
    const overflow = top + actor.height - scrollView.height;
    if (top < 0) adjustment.value += top;
    else if (overflow > 0) adjustment.value += Math.min(overflow, top);
}

// The menu as a whole scrolls. A submenu with a scrollbar of its own would be squeezed
// to almost nothing inside it.
function makeSubMenuItem(text) {
    const item = new PopupMenu.PopupSubMenuMenuItem(text);
    item.menu._needsScrollbar = () => false;
    // Leave the mouse wheel to the menu.
    item.menu.actor.enable_mouse_scrolling = false;
    return item;
}

function makeCswapAccountDetails(account) {
    const wrap = makeVerticalBox('tokens-popup-section');
    const now = Date.now();
    const meta = [account.plan];
    if (Number.isFinite(account.fetchedAt))
        meta.push(`cached ${fmtAge(Math.max(0, now - account.fetchedAt))}`);
    if (meta.some(Boolean)) {
        wrap.add_child(new St.Label({
            text: meta.filter(Boolean).join(' · '), style_class: 'tokens-svc-header-meta',
        }));
    }
    if (account.status !== 'ok') {
        wrap.add_child(new St.Label({
            text: `Usage: ${account.status.replaceAll('_', ' ')}`, style_class: 'tokens-warn',
        }));
    }
    for (const [label, w] of account.rows) {
        const reset = Date.parse(w.resetsAt);
        wrap.add_child(makeWindowRow(label, w.pct, Number.isFinite(reset) ? new Date(reset) : null, now));
    }
    const spend = account.spend;
    if (Number.isFinite(spend?.pct)) {
        wrap.add_child(makeWindowRow('Extra usage', spend.pct, null, now));
        if (Number.isFinite(spend.used) && Number.isFinite(spend.limit)) {
            wrap.add_child(new St.Label({
                text: `${spend.used.toFixed(2)} / ${spend.limit.toFixed(2)} ${spend.currency ?? ''}`.trim(),
                style_class: 'tokens-extra',
            }));
        }
    } else if (!account.rows.length && account.status === 'ok') {
        wrap.add_child(new St.Label({ text: 'no usage windows reported', style_class: 'tokens-empty' }));
    }
    return wrap;
}

// ---------- CLI updates ----------

// Null when the file does not exist; other read errors propagate so that they
// are reported instead of silently falling back to the defaults.
async function readConfigText() {
    try {
        const [contents] = await Gio.File.new_for_path(CONFIG_PATH).load_contents_async(null);
        return new TextDecoder().decode(contents);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return null;
        throw e;
    }
}

function parseToolConfig(text) {
    const config = JSON.parse(text);
    // A file with only a CircleCI token keeps the default tools.
    const tools = config && config.tools === undefined ? DEFAULT_CONFIG.tools : config?.tools;
    if (!Array.isArray(tools)) throw new Error('"tools" must be an array');
    if (config.circleci !== undefined && typeof config.circleci?.token !== 'string')
        throw new Error('"circleci.token" must be a string');
    const names = new Set();
    return tools.map((tool, i) => {
        const fail = msg => {
            throw new Error(`tools[${i}]: ${msg}`);
        };
        const command = key => {
            const value = tool[key];
            if (typeof value === 'string' && value.trim()) return ['sh', '-c', value];
            if (Array.isArray(value) && value.length && value[0] &&
                value.every(arg => typeof arg === 'string')) return value;
            return fail(`"${key}" must be a command string or an array of strings`);
        };
        const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
        if (!name) fail('"name" is required');
        if (names.has(name)) fail(`duplicate name "${name}"`);
        names.add(name);
        let versionPattern = null;
        if (tool.versionPattern != null) {
            if (typeof tool.versionPattern !== 'string' || !tool.versionPattern)
                fail('"versionPattern" must be a non-empty string');
            try {
                versionPattern = new RegExp(tool.versionPattern);
            } catch (e) {
                fail(`"versionPattern": ${e.message}`);
            }
        }
        return {
            name,
            updateArgv: command('update'),
            versionArgv: tool.version == null ? null : command('version'),
            versionPattern,
        };
    });
}

function makeCliLauncher(flags) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.SEARCH_PATH_FROM_ENVP | flags,
    });
    launcher.set_cwd(HOME);
    // Native Claude, uv tools and RTK install in ~/.local/bin even when the
    // desktop PATH omits it.
    const path = GLib.getenv('PATH') || '/usr/local/bin:/usr/bin:/bin';
    launcher.setenv('PATH', `${path}:${HOME}/.local/bin`, true);
    return launcher;
}

async function readCliVersion({ versionArgv: argv, versionPattern }) {
    if (!argv) return null;
    const cancellable = new Gio.Cancellable();
    let child;
    let timeoutId;
    try {
        child = makeCliLauncher(Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE)
            .spawnv(['timeout', '-k', '2', String(VERSION_TIMEOUT_SEC), ...argv]);
        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, VERSION_TIMEOUT_SEC + 5, () => {
            timeoutId = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        const [stdout] = await child.communicate_utf8_async(null, cancellable);
        if (!child.get_successful()) return null;
        const match = stdout?.match(versionPattern ?? /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/);
        return match?.[1] ?? match?.[0] ?? null;
    } catch {
        // Missing executable, unusable output or timeout: shown as "not installed".
        return null;
    } finally {
        if (timeoutId) GLib.Source.remove(timeoutId);
        if (cancellable.is_cancelled()) child?.force_exit();
    }
}

// A hung update (stalled download, stuck installer) would otherwise leave the
// tool "Updating…" and block every later update until the shell restarts.
// coreutils `timeout` runs the command in its own process group and signals
// the whole group, so curl/npm grandchildren die too; the GLib timer is only a
// backstop in case `timeout` itself does not return.
async function runCliUpdate(argv) {
    const cancellable = new Gio.Cancellable();
    let child;
    let timeoutId;
    try {
        child = makeCliLauncher(Gio.SubprocessFlags.STDOUT_SILENCE).spawnv(
            ['timeout', '-k', '10', String(UPDATE_TIMEOUT_SEC), ...argv]);
        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, UPDATE_TIMEOUT_SEC + 30, () => {
            timeoutId = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        await child.wait_async(cancellable);
        if (child.get_successful()) return 'Complete';
        if (child.get_if_signaled()) return `Stopped (signal ${child.get_term_sig()})`;
        const code = child.get_exit_status();
        if (code === 124 || code === 137) return 'Timed out';
        if (code === 127) return argv[0] === 'sh' ? 'Command not found' : `${argv[0]} not found`;
        return `Failed (exit ${code})`;
    } catch (e) {
        if (cancellable.is_cancelled()) return 'Timed out';
        console.warn(`coding-agent-quota: ${argv[0]} update failed: ${e.message}`);
        if (e.matches?.(GLib.spawn_error_quark(), GLib.SpawnError.NOENT))
            return 'timeout not found';
        return `Could not run ${argv[0]}`;
    } finally {
        if (timeoutId) GLib.Source.remove(timeoutId);
        if (cancellable.is_cancelled()) child?.force_exit();
    }
}

function fmtCliStatus(tool) {
    if (tool.status === undefined) return '';
    if (tool.status === null) return 'Updating…';
    if (tool.status !== 'Complete') return tool.status;
    if (!tool.previous) return 'Complete';
    if (tool.previous && tool.version && tool.previous !== tool.version)
        return `Updated from ${tool.previous}`;
    return 'Up to date';
}

// ---------- /tmp ----------

// Runs tmp-cleaner.js, which explains why it is a separate program. A scan is stopped
// when it hangs. A deletion is not, because it can be holding files to put back.
async function runTmpCleaner(extPath, args, input = null) {
    const command = ['gjs', '-m', GLib.build_filenamev([extPath, 'tmp-cleaner.js']), ...args];
    const child = input === null
        ? makeCliLauncher(Gio.SubprocessFlags.STDOUT_PIPE)
            .spawnv(['timeout', '-k', '10', String(TMP_TIMEOUT_SEC), ...command])
        : makeCliLauncher(Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDIN_PIPE).spawnv(command);
    const [stdout] = await child.communicate_utf8_async(input, null);
    if (child.get_successful()) return JSON.parse(stdout);
    const code = child.get_if_exited() ? child.get_exit_status() : null;
    throw new Error(code === 127 ? 'gjs not found' : code === 124 ? 'timed out' : 'details are in the system log');
}

function fmtBytes(bytes) {
    return GLib.format_size_full(bytes, GLib.FormatSizeFlags.IEC_UNITS);
}

function fmtItems(count) {
    return count === 1 ? '1 item' : `${count} items`;
}

// ---------- indicator ----------

const QuotaIndicator = GObject.registerClass(
class QuotaIndicator extends PanelMenu.Button {
    _init(extPath, onUpdateClis, onEditConfig, onDeleteTmp) {
        super._init(0.0, 'Coding Agent Quota', false);

        this._extPath = extPath;
        this._destroyed = false;
        this._refreshTask = null;
        this._switchCancellable = null;
        this._switchItems = [];
        this._onDeleteTmp = onDeleteTmp;
        this._cancelQuestion = null;
        this._gicons = new Map();
        // Without a timeout a single hung connection would wedge `_refreshTask`
        // forever and permanently freeze the panel.
        this._session = new Soup.Session({ timeout: HTTP_TIMEOUT_SEC });

        this._panelBox = new St.BoxLayout({
            style_class: 'tokens-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._panelBox);

        // placeholder until async setup completes
        this._placeholder = new St.Label({
            text: '…',
            style_class: 'tokens-panel-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panelBox.add_child(this._placeholder);

        this._buildMenu(onUpdateClis, onEditConfig);

        // Fire-and-forget async setup; UI populates as it completes.
        this._setupAsync().catch(e => {
            console.error(`coding-agent-quota: setup failed: ${e}`);
        });
    }

    async _setupAsync() {
        try {
            await this._preloadGicons();
        } catch (e) {
            console.error(`coding-agent-quota: preload failed: ${e}`);
        }
        if (this._destroyed) return;

        // Replace placeholder with real panel widgets regardless of preload outcome —
        // missing icons render as blanks, but the percent text still works.
        if (this._placeholder) {
            this._panelBox.remove_child(this._placeholder);
            this._placeholder.destroy();
            this._placeholder = null;
        }
        this._claudePanel = this._mkPanelService('claude');
        this._codexPanel  = this._mkPanelService('codex');
        this._panelBox.add_child(this._claudePanel.box);
        this._panelBox.add_child(this._codexPanel.box);
        // Only there while something is running.
        this._circlePanel = this._mkPanelService('circleci');
        this._circlePanel.box.hide();
        this._panelBox.add_child(this._circlePanel.box);

        try {
            await this._refresh(false);
        } catch (e) {
            console.error(`coding-agent-quota: initial refresh failed: ${e}`);
        }
        if (this._destroyed) return;

        // Timer is installed unconditionally so a transient first-cycle failure
        // self-heals on the next tick instead of leaving the panel frozen.
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SEC, () => {
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._refresh(false).catch(e => {
                console.error(`coding-agent-quota: refresh failed: ${e}`);
            });
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _preloadGicons() {
        for (const name of ['claude', 'codex', 'circleci']) {
            const srcPath = GLib.build_filenamev([
                this._extPath, 'icons', `${name}-symbolic.svg`,
            ]);
            const text = await readText(srcPath);
            if (!text) continue;
            const baked = text.includes('currentColor')
                ? text.replaceAll('currentColor', '#ffffff')
                : text;
            const bytes = GLib.Bytes.new(new TextEncoder().encode(baked));
            this._gicons.set(name, new Gio.BytesIcon({ bytes }));
        }
    }

    _mkIcon(name, sizePx, styleClass) {
        return new St.Icon({
            gicon: this._gicons.get(name),
            icon_size: sizePx,
            style_class: styleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _mkPanelService(iconName) {
        const box = new St.BoxLayout({
            style_class: 'tokens-panel-svc',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const icon = this._mkIcon(iconName, PANEL_ICON_PX, 'tokens-panel-icon');
        const pctLabel = new St.Label({
            text: '—',
            style_class: 'tokens-panel-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(icon);
        box.add_child(pctLabel);
        return { box, icon, pct: pctLabel };
    }

    _setPanelPct(svc, value, error) {
        if (!svc) return;
        for (const c of ['ok', 'warn', 'danger', 'error']) {
            svc.pct.remove_style_class_name(`tokens-panel-pct-${c}`);
        }
        if (error) {
            svc.pct.text = '!';
            svc.pct.add_style_class_name('tokens-panel-pct-error');
            return;
        }
        if (value == null) {
            svc.pct.text = '—';
            return;
        }
        svc.pct.text = pct(value);
        svc.pct.add_style_class_name(severityClass(value, 'tokens-panel-pct'));
    }

    _buildMenu(onUpdateClis, onEditConfig) {
        // PanelMenu limits the menu to the height of the screen, so the content scrolls.
        const content = new PopupMenu.PopupMenuSection();
        content.actor = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        // Setting `child` has no effect in Shell 45, and later versions lack add_actor().
        if (content.actor.add_actor) content.actor.add_actor(content.box);
        else content.actor.child = content.box;
        content.actor._delegate = content;
        this.menu.addMenuItem(content);
        content.connect('active-changed', (_content, item) => {
            if (item) scrollTo(content.actor, item.actor);
        });

        this._claudeSection = new PopupMenu.PopupMenuSection();
        content.addMenuItem(this._claudeSection);

        content.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._codexSection = new PopupMenu.PopupMenuSection();
        content.addMenuItem(this._codexSection);

        content.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Hidden without a CircleCI token. The menu then also hides one of the two
        // separators around it.
        this._circleSection = new PopupMenu.PopupMenuSection();
        this._circleSection.actor.hide();
        content.addMenuItem(this._circleSection);

        content.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._tmpSection = new PopupMenu.PopupMenuSection();
        content.addMenuItem(this._tmpSection);
        this._tmpCleanItem = new PopupMenu.PopupMenuItem('');
        content.addMenuItem(this._tmpCleanItem);
        this._tmpFolders = makeSubMenuItem('Largest folders');
        content.addMenuItem(this._tmpFolders);
        for (const menu of [this.menu, this._tmpFolders.menu]) {
            menu.connect('open-state-changed', (_menu, open) => {
                if (!open) this._cancelQuestion?.();
            });
        }

        content.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem('Refresh now');
        refreshItem.connect('activate', () => {
            this._refresh(true).catch(e => {
                console.error(`coding-agent-quota: refresh failed: ${e}`);
            });
        });
        content.addMenuItem(refreshItem);
        this._updateItem = content.addAction('Update CLIs', onUpdateClis);
        // Above the list, whose length is up to the user and can overflow the screen.
        content.addAction('Edit settings…', onEditConfig);
        this._updateSection = new PopupMenu.PopupMenuSection();
        content.addMenuItem(this._updateSection);
    }

    renderCliUpdates(updates, running, configError) {
        this._updateItem.setSensitive(!running && updates.length > 0);
        this._updateItem.label.text = running ? 'Updating CLIs…' : 'Update CLIs';
        this._updateSection.removeAll();
        const wrap = makeVerticalBox('tokens-cli-list');
        for (const tool of updates) {
            const row = new St.BoxLayout({ style_class: 'tokens-cli-row' });
            row.add_child(new St.Label({ text: tool.name, style_class: 'tokens-cli-name' }));
            const version = !tool.versionArgv ? '—'
                : tool.version === undefined ? '…'
                : tool.version ?? 'not installed';
            row.add_child(new St.Label({
                text: version,
                style_class: tool.version ? 'tokens-cli-version' : 'tokens-cli-version tokens-empty',
                x_expand: true,
            }));
            const status = fmtCliStatus(tool);
            if (status) {
                const failed = tool.status && tool.status !== 'Complete' && tool.status !== WAITING;
                row.add_child(new St.Label({
                    text: status,
                    style_class: failed ? 'tokens-cli-status tokens-warn' : 'tokens-cli-status',
                }));
            }
            wrap.add_child(row);
        }
        if (configError) {
            const label = new St.Label({
                text: `config.json not applied: ${configError}`,
                style_class: 'tokens-warn tokens-cli-error',
            });
            label.clutter_text.line_wrap = true;
            wrap.add_child(label);
        }
        addCustomItem(this._updateSection, wrap);
    }

    // The first click asks, the second one runs. `activate` is replaced because the
    // menu closes on the signal that the original emits.
    _askFirst(item, label, question, run, onAsked = () => {}) {
        const text = label.text;
        let askedAt = null;
        const cancel = () => {
            askedAt = null;
            label.text = text;
            onAsked(false);
            this._cancelQuestion = null;
        };
        item.activate = event => {
            // Holding down a key is still one press.
            if (event?.get_flags() & Clutter.EventFlags.FLAG_REPEATED) return;
            if (askedAt === null) {
                this._cancelQuestion?.();
                this._cancelQuestion = cancel;
                askedAt = Date.now();
                label.text = question;
                onAsked(true);
            } else if (Date.now() - askedAt >= CONFIRM_DELAY_MS) {
                // Sooner, it is the second half of a double click.
                cancel();
                // Deferred: running redraws the list and destroys this very item.
                Promise.resolve().then(run);
            }
        };
    }

    renderTmp({ scan, busy, error }) {
        this._cancelQuestion?.();

        this._tmpSection.removeAll();
        const wrap = makeVerticalBox('tokens-popup-section');
        const { used, limit, quotaUnknown } = scan?.usage ?? {};
        if (limit) {
            const row = makeWindowRow('/tmp', 100 * used / limit, null, 0);
            row.add_child(new St.Label({
                text: `${fmtBytes(used)} of ${fmtBytes(limit)}`,
                style_class: 'tokens-window-reset',
            }));
            wrap.add_child(row);
        } else {
            wrap.add_child(new St.Label({
                text: `/tmp  ${scan ? fmtBytes(scan.total) : '…'}`,
                style_class: 'tokens-window-label',
            }));
        }
        const warnings = [error && `could not check /tmp: ${error}`,
            quotaUnknown && 'could not read your /tmp quota with `quota`'];
        for (const text of warnings.filter(Boolean))
            wrap.add_child(new St.Label({ text, style_class: 'tokens-warn' }));
        addCustomItem(this._tmpSection, wrap);

        const stale = scan?.stale;
        const count = stale?.items.length ?? 0;
        const { label } = this._tmpCleanItem;
        label.text = busy === 'delete' ? 'Deleting…'
            : !scan ? `Clean up older than ${TMP_IDLE_HOURS}h`
            : !count ? `Nothing older than ${TMP_IDLE_HOURS}h to clean up`
            : `Clean up older than ${TMP_IDLE_HOURS}h (${fmtBytes(stale.bytes)})`;
        this._tmpCleanItem.setSensitive(!busy && count > 0);
        if (count) {
            this._askFirst(this._tmpCleanItem, label,
                `Delete ${fmtItems(count)}, ${fmtBytes(stale.bytes)}? Click again`,
                () => this._onDeleteTmp(stale));
        }

        this._tmpFolders.setSensitive(!!scan?.largest.length);
        this._tmpFolders.menu.removeAll();
        for (const folder of scan?.largest ?? []) {
            const item = new PopupMenu.PopupBaseMenuItem();
            const name = new St.Label({ text: folder.path, style_class: 'tokens-tmp-name', x_expand: true });
            name.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            name.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            item.add_child(name);
            const age = fmtAge(Math.max(0, Date.now() - folder.changed * 1000));
            item.add_child(new St.Label({
                text: `${fmtBytes(folder.bytes)} · ${age} ago`, style_class: 'tokens-tmp-detail',
            }));
            const action = new St.Label({
                text: folder.keep ? 'In use' : 'Delete',
                style_class: folder.keep ? 'tokens-tmp-detail' : 'tokens-tmp-delete',
            });
            item.add_child(action);
            item.setSensitive(!busy && !folder.keep);
            this._askFirst(item, action, 'Click again',
                () => this._onDeleteTmp({
                    unchangedSince: scan.scannedAt,
                    items: [{ path: folder.path, inode: folder.inode }],
                }),
                // Shows the whole path of what is about to go.
                asked => {
                    name.clutter_text.ellipsize = asked ? Pango.EllipsizeMode.NONE : Pango.EllipsizeMode.MIDDLE;
                    name.clutter_text.line_wrap = asked;
                });
            this._tmpFolders.menu.addMenuItem(item);
        }
    }

    // Concurrent callers share the refresh already in flight.
    _refresh(force) {
        if (this._destroyed) return Promise.resolve();
        this._refreshTask ??= this._doRefresh(force).finally(() => {
            this._refreshTask = null;
        });
        return this._refreshTask;
    }

    async _doRefresh(force) {
        // Self-heal: preloadGicons failed during setup. Retry once per refresh
        // until icons load, since the panel boxes already exist without them.
        if (this._gicons.size === 0) {
            try { await this._preloadGicons(); } catch {}
            if (this._destroyed) return;
        }

        const [claudeRes, codexRes, circleRes] = await Promise.allSettled([
            this._getClaudeData(force),
            getCodexUsage(this._session, force),
            getCircleBuilds(this._session, force),
        ]);
        if (this._destroyed) return;

        const claudeData = claudeRes.status === 'fulfilled' ? claudeRes.value : null;
        const claudeErr = claudeRes.status === 'rejected'
            ? (claudeRes.reason?.message ?? String(claudeRes.reason)) : null;
        const codexData = codexRes.status === 'fulfilled' ? codexRes.value : null;
        const codexErr = codexRes.status === 'rejected'
            ? (codexRes.reason?.message ?? String(codexRes.reason)) : null;

        this._renderPanel(claudeData, codexData?.usage, claudeErr, codexErr);
        this._renderClaude(claudeData, claudeErr);
        this._renderCodex(codexData, codexErr);
        this._renderCircle(circleRes.value ?? null);
    }

    async _switchAccount(account) {
        if (this._switchCancellable || _switchProcess) return;
        const cancellable = this._switchCancellable = new Gio.Cancellable();
        for (const item of this._switchItems) item.setSensitive(false);
        try {
            const message = await switchCswapAccount(account, cancellable);
            if (this._destroyed) return;
            Main.notify('Claude account switched', message);
        } catch (e) {
            if (this._destroyed) return;
            Main.notifyError('Claude account switch failed', e.message ?? String(e));
        } finally {
            this._switchCancellable = null;
        }
        // A refresh already in flight may have read the list before the switch.
        await this._refreshTask?.catch(() => {});
        // The single-account cache and backoff belong to the previous account.
        await writeText(CLAUDE_CACHE_PATH, '{}');
        _claudeBackoffUntil = 0;
        await this._refresh(false);
    }

    async _getClaudeData(force) {
        this._cswapCancellable = new Gio.Cancellable();
        const [accounts, settings] = await Promise.all([
            readCswapAccounts(this._cswapCancellable),
            loadJson(`${HOME}/.claude/settings.json`),
        ]);
        this._cswapCancellable = null;
        if (this._destroyed) return null;
        const model = fmtClaudeModel(settings?.model);
        if (accounts) return { accounts, model };
        return { ...await getClaudeUsage(this._session, force), model };
    }

    _renderPanel(claudeData, codexUsage, claudeErr, codexErr) {
        if (!this._claudePanel || !this._codexPanel) return;
        const worst = (...vals) => {
            const xs = vals.filter(v => v != null);
            return xs.length ? Math.max(...xs) : null;
        };
        const active = claudeData?.accounts?.find(a => a.active);
        let cc = active?.percent ?? null;
        const claude = claudeData?.usage;
        if (claude) {
            const limitPcts = Array.isArray(claude.limits)
                ? claude.limits.map(l => l?.percent) : [];
            cc = limitPcts.some(v => v != null)
                ? worst(...limitPcts)
                : worst(claude.five_hour?.utilization, claude.seven_day?.utilization);
        }
        const rl = codexUsage?.rate_limit;
        const cx = rl
            ? worst(rl.primary_window?.used_percent, rl.secondary_window?.used_percent)
            : null;
        const activeError = active && cc == null &&
            !['ok', 'no_credentials', 'api_key'].includes(active.status);
        this._setPanelPct(this._claudePanel, cc, !!claudeErr || activeError);
        this._setPanelPct(this._codexPanel, cx, !!codexErr);
    }

    _renderClaude(data, err) {
        const expanded = this._cswapItems?.find(item => item.menu.isOpen)?.account;
        this._cswapItems = [];
        this._switchItems = [];
        this._claudeSection.removeAll();

        const wrap = makeVerticalBox('tokens-popup-section');

        if (data?.accounts) {
            const meta = [data.model, !data.accounts.some(a => a.active) && 'No active account']
                .filter(Boolean).join(' · ');
            wrap.add_child(makeServiceHeader(
                this._mkIcon('claude', HEADER_ICON_PX, 'tokens-svc-header-icon'), 'Claude Code', meta));
            addCustomItem(this._claudeSection, wrap);
            for (const account of data.accounts) {
                const label = [`#${account.number} ${account.name}`, account.active && 'Active',
                    account.disabled && 'Disabled', account.percent != null && pct(account.percent)]
                    .filter(Boolean).join(' · ');
                const item = makeSubMenuItem(label);
                item.account = account;
                this._cswapItems.push(item);
                this._claudeSection.addMenuItem(item);
                addCustomItem(item.menu, makeCswapAccountDetails(account));
                if (!account.active) {
                    const switchItem = item.menu.addAction('Switch to this account', () => {
                        this._switchAccount(account).catch(e => {
                            console.error(`coding-agent-quota: refresh failed: ${e}`);
                        });
                    });
                    switchItem.setSensitive(!this._switchCancellable && !_switchProcess);
                    this._switchItems.push(switchItem);
                }
                if (expanded && sameCswapAccount(account, expanded)) item.menu.open();
            }
            return;
        }

        const metaParts = data?.model ? [data.model] : [];
        const plan = fmtPlan(data?.oauth);
        if (plan) metaParts.push(plan);
        if (data?.usage) {
            metaParts.push(data.fromCache
                ? `cached ${fmtAge(Date.now() - data.fetchedAt)}`
                : 'just now');
        }
        wrap.add_child(makeServiceHeader(
            this._mkIcon('claude', HEADER_ICON_PX, 'tokens-svc-header-icon'),
            'Claude Code', metaParts.join(' · ')));

        if (data?.notConfigured) {
            wrap.add_child(new St.Label({ text: 'Not configured', style_class: 'tokens-empty' }));
            addCustomItem(this._claudeSection, wrap);
            return;
        }
        if (err) {
            wrap.add_child(new St.Label({ text: err, style_class: 'tokens-error' }));
            addCustomItem(this._claudeSection, wrap);
            return;
        }
        if (!data?.usage) {
            wrap.add_child(new St.Label({ text: 'no data', style_class: 'tokens-empty' }));
            addCustomItem(this._claudeSection, wrap);
            return;
        }

        if (data.fetchError) {
            wrap.add_child(new St.Label({
                text: `refresh failed: ${data.fetchError}`,
                style_class: 'tokens-warn',
            }));
        }

        const now = Date.now();
        const limits = Array.isArray(data.usage.limits)
            ? data.usage.limits.filter(l => l && l.percent != null)
            : [];
        if (limits.length) {
            // Current responses carry an authoritative `limits` array, including
            // model-scoped weeklies that never appear as top-level window keys.
            for (const l of limits) {
                const reset = l.resets_at ? new Date(l.resets_at) : null;
                wrap.add_child(makeWindowRow(claudeLimitLabel(l), l.percent, reset, now));
            }
        } else {
            // Legacy fallback (older cached payloads): iterate known keys first
            // (stable order), then any newly-introduced window keys discovered
            // in the response so server-side additions surface without a code change.
            const known = Object.keys(KNOWN_WINDOWS);
            const usageKeys = Object.keys(data.usage);
            const extras = usageKeys.filter(k =>
                !known.includes(k) && k !== 'extra_usage' &&
                data.usage[k] && typeof data.usage[k] === 'object' &&
                'utilization' in data.usage[k]
            ).sort();

            for (const key of [...known, ...extras]) {
                const w = data.usage[key];
                if (!w || typeof w !== 'object' || w.utilization == null) continue;
                const reset = w.resets_at ? new Date(w.resets_at) : null;
                wrap.add_child(makeWindowRow(windowLabel(key), w.utilization, reset, now));
            }
        }

        const e = data.usage.extra_usage;
        if (e?.is_enabled) {
            if (e.utilization != null) {
                wrap.add_child(makeWindowRow('Extra usage', e.utilization, null, now));
            }
            const used = (e.used_credits ?? 0).toFixed(2);
            const cap  = (e.monthly_limit ?? 0).toFixed(2);
            wrap.add_child(new St.Label({
                text: `Extra: ${used} / ${cap} ${e.currency ?? ''}`.trim(),
                style_class: 'tokens-extra',
            }));
        } else if (e?.disabled_reason) {
            wrap.add_child(new St.Label({
                text: `Extra usage disabled: ${e.disabled_reason}`,
                style_class: 'tokens-extra',
            }));
        }
        addCustomItem(this._claudeSection, wrap);
    }

    _renderCodex(data, err) {
        this._codexSection.removeAll();
        const wrap = makeVerticalBox('tokens-popup-section');

        const usage = data?.usage;
        const metaParts = [];
        const plan = fmtCodexPlan(usage?.plan_type);
        if (plan) metaParts.push(plan);
        if (usage) {
            metaParts.push(data.fromCache
                ? `cached ${fmtAge(Date.now() - data.fetchedAt)}`
                : 'just now');
        }
        wrap.add_child(makeServiceHeader(
            this._mkIcon('codex', HEADER_ICON_PX, 'tokens-svc-header-icon'),
            'Codex', metaParts.join(' · ')));

        if (data?.notConfigured) {
            wrap.add_child(new St.Label({ text: 'Not configured', style_class: 'tokens-empty' }));
            addCustomItem(this._codexSection, wrap);
            return;
        }
        if (err) {
            wrap.add_child(new St.Label({ text: err, style_class: 'tokens-error' }));
            addCustomItem(this._codexSection, wrap);
            return;
        }
        if (!usage) {
            wrap.add_child(new St.Label({ text: 'no data', style_class: 'tokens-empty' }));
            addCustomItem(this._codexSection, wrap);
            return;
        }

        if (data.fetchError) {
            wrap.add_child(new St.Label({
                text: `refresh failed: ${data.fetchError}`,
                style_class: 'tokens-warn',
            }));
        }
        if (usage.rate_limit_reached_type) {
            wrap.add_child(new St.Label({
                text: `rate limit reached (${usage.rate_limit_reached_type})`,
                style_class: 'tokens-warn',
            }));
        }
        if (usage.spend_control?.reached) {
            wrap.add_child(new St.Label({
                text: 'spend limit reached',
                style_class: 'tokens-warn',
            }));
        }

        const now = Date.now();
        const rl = usage.rate_limit;
        let rows = 0;
        for (const w of [rl?.primary_window, rl?.secondary_window]) {
            if (!w || w.used_percent == null) continue;
            rows++;
            wrap.add_child(makeWindowRow(
                codexWindowLabel(w), w.used_percent, codexResetDate(w, now), now));
        }

        // Model-scoped extras (e.g. promotional model limits) reported alongside
        // the account-wide windows; labeled by the server-provided limit_name.
        for (const extra of usage.additional_rate_limits ?? []) {
            const w = extra?.rate_limit?.primary_window;
            if (!w || w.used_percent == null) continue;
            rows++;
            wrap.add_child(makeWindowRow(
                extra.limit_name ?? 'Additional', w.used_percent, codexResetDate(w, now), now));
        }

        if (rows === 0) {
            wrap.add_child(new St.Label({ text: 'no usage windows reported', style_class: 'tokens-empty' }));
        }

        addCustomItem(this._codexSection, wrap);
    }

    _renderCircle(data) {
        const now = Date.now();
        const builds = data?.builds ?? [];

        if (this._circlePanel) {
            const { box, pct: label } = this._circlePanel;
            box.visible = builds.length > 0 || !!data?.tokenProblem;
            label.text = data?.tokenProblem ? '!' : builds.length ? fmtCirclePanel(builds, now) : '';
            const alert = data?.tokenProblem ? 'error' : builds.some(b => b.failing) ? 'warn' : null;
            for (const c of ['warn', 'error']) label.remove_style_class_name(`tokens-panel-pct-${c}`);
            if (alert) label.add_style_class_name(`tokens-panel-pct-${alert}`);
        }

        this._circleSection.removeAll();
        this._circleSection.actor.visible = !!data;
        if (!data) return;
        const wrap = makeVerticalBox('tokens-popup-section');
        wrap.add_child(makeServiceHeader(
            this._mkIcon('circleci', HEADER_ICON_PX, 'tokens-svc-header-icon'),
            'CircleCI', builds.length ? `${builds.length} running` : ''));
        if (data.error) {
            wrap.add_child(new St.Label({
                text: data.tokenProblem ? data.error : `refresh failed: ${data.error}`,
                style_class: data.tokenProblem ? 'tokens-error' : 'tokens-warn',
            }));
        }
        for (const build of builds) wrap.add_child(makeBuildRow(build, now));
        if (!builds.length && !data.error)
            wrap.add_child(new St.Label({ text: 'No builds running', style_class: 'tokens-empty' }));
        addCustomItem(this._circleSection, wrap);
    }

    destroy() {
        this._destroyed = true;
        this._cswapCancellable?.cancel();
        this._switchCancellable?.cancel();
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        super.destroy();
    }
});

export default class QuotaExtension extends Extension {
    enable() {
        this._indicator = new QuotaIndicator(this.path,
            () => this._updateClis().catch(e => {
                console.error(`coding-agent-quota: update failed: ${e}`);
            }),
            () => this._editConfig().catch(e => {
                Main.notifyError('Could not open the settings', `${CONFIG_PATH}: ${e.message}`);
            }),
            request => this._deleteTmp(request).catch(e => {
                console.error(`coding-agent-quota: /tmp cleanup failed: ${e}`);
            }));
        // Tool state outlives the indicator: a screen lock can destroy it while
        // a package install is running.
        this._cliTools ??= [];
        this._renderCliTools();
        // Outlives the indicator for the same reason.
        this._tmp ??= { scan: null, busy: null, error: null };
        this._renderTmp();
        this._indicator.menu.connect('open-state-changed', (_menu, open) => {
            if (!open) return;
            this._syncTools();
            this._checkTmp();
        });
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._syncTools();
    }

    _renderCliTools() {
        this._indicator?.renderCliUpdates(this._cliTools, !!this._updating, this._configError);
    }

    // The list is only visible in the menu, so rereading the config when the menu
    // opens is enough to pick up edits; no file monitor is needed.
    // Edits are held back during an update so that it runs what was on screen when
    // it started.
    async _syncTools() {
        let error = null;
        try {
            const text = await readConfigText() ?? DEFAULT_CONFIG_TEXT;
            if (this._updating) return;
            if (text !== this._configText) {
                this._cliTools = parseToolConfig(text);
                this._versionsCheckedAt = null;
                this._configText = text;
            }
        } catch (e) {
            // Keep the last valid list and say why the edit was not applied.
            error = e.message ?? String(e);
            if (this._configText === undefined) {
                this._cliTools = parseToolConfig(DEFAULT_CONFIG_TEXT);
                this._configText = DEFAULT_CONFIG_TEXT;
            }
        }
        this._configError = error;
        if (!this._indicator) return;
        this._renderCliTools();
        this._checkCliVersions();
    }

    async _editConfig() {
        const file = Gio.File.new_for_path(CONFIG_PATH);
        if (await readConfigText() === null) {
            try {
                await file.get_parent().make_directory_async(GLib.PRIORITY_DEFAULT, null);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) throw e;
            }
            await file.replace_contents_async(new TextEncoder().encode(DEFAULT_CONFIG_TEXT),
                null, false, Gio.FileCreateFlags.PRIVATE, null);
        }
        await new Promise((resolve, reject) => {
            Gio.AppInfo.launch_default_for_uri_async(file.get_uri(),
                global.create_app_launch_context(0, -1), null, (_, res) => {
                    try {
                        resolve(Gio.AppInfo.launch_default_for_uri_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _checkCliVersions() {
        // Claude Code auto-updates itself, so recheck occasionally on menu open.
        const now = Date.now();
        if (this._updating || now - (this._versionsCheckedAt ?? 0) < VERSION_RECHECK_MS) return;
        this._versionsCheckedAt = now;
        for (const tool of this._cliTools) {
            readCliVersion(tool).then(version => {
                // Superseded by an update or a newer check.
                if (this._versionsCheckedAt !== now) return;
                tool.version = version;
                this._renderCliTools();
            });
        }
    }

    // Tools update one at a time: parallel `npm install -g` runs modify the same
    // global tree, and a shell command does not reveal which programs it runs.
    async _updateClis() {
        if (this._updating) return;
        this._updating = true;
        this._versionsCheckedAt = null;
        for (const tool of this._cliTools) {
            tool.previous = tool.version;
            tool.status = WAITING;
        }
        for (const tool of this._cliTools) {
            tool.status = null;
            this._renderCliTools();
            const status = await runCliUpdate(tool.updateArgv);
            tool.version = await readCliVersion(tool);
            tool.status = status;
        }
        this._updating = false;
        this._versionsCheckedAt = Date.now();
        this._renderCliTools();
        // Apply config edits made during the update.
        await this._syncTools();
    }

    _renderTmp() {
        this._indicator?.renderTmp(this._tmp);
    }

    async _checkTmp() {
        if (this._tmp.busy) return;
        this._tmp.busy = 'scan';
        this._renderTmp();
        await this._scanTmp();
    }

    async _scanTmp() {
        const tmp = this._tmp;
        try {
            tmp.scan = await runTmpCleaner(this.path, ['scan', String(TMP_IDLE_HOURS)]);
            tmp.error = null;
        } catch (e) {
            tmp.scan = null;
            tmp.error = e.message;
        }
        tmp.busy = null;
        this._renderTmp();
    }

    async _deleteTmp({ unchangedSince, items }) {
        const tmp = this._tmp;
        if (tmp.busy) return;
        tmp.busy = 'delete';
        this._renderTmp();
        let result = null;
        let error = null;
        try {
            result = await runTmpCleaner(this.path, ['delete'], JSON.stringify({ unchangedSince, items }));
        } catch (e) {
            error = e.message;
        }
        // Also after an error, which can leave part of the files deleted.
        await this._scanTmp();
        if (error) {
            Main.notifyError('Could not clean up /tmp', error);
            return;
        }
        const { used, limit } = tmp.scan?.usage ?? {};
        const message = [
            limit && `${fmtBytes(used)} of ${fmtBytes(limit)} in use.`,
            result.kept && `Kept ${fmtItems(result.kept)} now in use or changed.`,
            result.failed && `Could not finish ${fmtItems(result.failed)}.`,
            result.left.length && `What is left is in ${result.left.join(', ')}.`,
        ].filter(Boolean).join(' ');
        if (result.deleted) Main.notify(`Deleted ${fmtItems(result.deleted)} from /tmp`, message);
        else Main.notifyError('Nothing was deleted from /tmp', message);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
