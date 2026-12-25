// Measures and cleans the user's own files in /tmp for extension.js:
//
//     gjs -m tmp-cleaner.js scan <idle hours>
//     gjs -m tmp-cleaner.js delete    (stdin: {"unchangedSince": <unix sec>, "items": [{"path", "inode"}]})
//
// Each command prints one line of JSON. This is a separate program because agents
// leave hundreds of thousands of files in /tmp, and walking them inside GNOME Shell
// would freeze the desktop. For the same reason synchronous I/O is fine here.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import system from 'system';

const UID = new Gio.Credentials().get_unix_user();
const CLAUDE_DIR = `claude-${UID}`;
const LARGEST_COUNT = 8;
// Longer than three file names, the most that identify an item.
const MAX_UNIT_PATH = 1024;
const REPLACEMENT_CHAR = String.fromCodePoint(0xFFFD);
// Holds items on their way out, see setAside().
const ASIDE_DIR = /^\.tmp-cleaner-\w{6}$/;
const SYSTEM_ENTRY = /^(\.X\d+-lock|\.(X11|ICE|XIM|font|Test)-unix|systemd-private-.*)$/;

// ---------- helpers ----------

// Processes end while they are examined, and those of other users are not readable.
// Anything but such an I/O error must not pass for "nothing is in use".
function ignoreIoError(e) {
    if (!(e instanceof GLib.Error)) throw e;
}

function readProc(path) {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch (e) {
        ignoreIoError(e);
        return '';
    }
}

// Not GLib.Dir, which GJS cannot open before GLib 2.80.
function listDir(path) {
    const names = [];
    try {
        const entries = Gio.File.new_for_path(path).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info; (info = entries.next_file(null));) names.push(info.get_name());
        entries.close(null);
    } catch (e) {
        ignoreIoError(e);
    }
    return names;
}

function listPids() {
    const pids = listDir('/proc').filter(name => /^\d+$/.test(name));
    if (!pids.length) throw new Error('could not list processes');
    return pids;
}

// Failures show in what is left on disk. Their messages would flood the journal.
function run(argv) {
    Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_SILENCE).wait(null);
}

function exists(path) {
    // GLib.file_test follows symlinks and would miss dangling ones.
    return Gio.File.new_for_path(path)
        .query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) !== Gio.FileType.UNKNOWN;
}

// ---------- mounts ----------

function parseMounts(text) {
    const unescape = s => s.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    return text.split('\n').filter(Boolean).map(line => {
        const [, , dev, fsRoot, point] = line.split(' ');
        return { dev, fsRoot: unescape(fsRoot), point: unescape(point), options: line.split(' - ')[1] ?? '' };
    });
}

function mountOf(path, mounts) {
    let best = null;
    for (const m of mounts) {
        const inside = m.point === '/' || path === m.point || path.startsWith(`${m.point}/`);
        // Later mounts cover earlier ones at the same place.
        if (inside && m.point.length >= (best?.point.length ?? 0)) best = m;
    }
    return best;
}

// ---------- usage ----------

export function parseQuota(text) {
    // The used column gets a * once it is over the limit.
    const row = text.match(/^\s*\S+\s+(\d+)\*?\s+(\d+)\s+(\d+)\s/m);
    if (!row) return null;
    const [used, soft, hard] = row.slice(1).map(kib => Number(kib) * 1024);
    const limit = hard || soft;
    return limit ? { used, limit } : null;
}

function readQuota(root) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    });
    launcher.setenv('LC_ALL', 'C', true);
    const child = launcher.spawnv(['quota', '-w', '-p', '-f', root]);
    const [, stdout] = child.communicate_utf8(null, null);
    // The exit status is also non-zero when the user is over the limit.
    const quota = parseQuota(stdout ?? '');
    return { quota, known: !!quota || child.get_successful() };
}

// The one with the least space left, which is hit first.
export function tightest(limits) {
    return limits.reduce((a, b) => b.limit - b.used < a.limit - a.used ? b : a);
}

// Usage against the limit that is hit first. Nulls when /tmp is a plain directory on a bigger
// filesystem, whose numbers would say nothing about /tmp.
function usage(root) {
    const mount = mountOf(root, parseMounts(readProc('/proc/self/mountinfo')));
    if (mount?.point !== root) return { used: null, limit: null };
    const info = Gio.File.new_for_path(root).query_filesystem_info('filesystem::*', null);
    const limit = info.get_attribute_uint64('filesystem::size');
    const filesystem = { used: limit - info.get_attribute_uint64('filesystem::free'), limit };
    let result = { quota: null, known: false };
    try {
        result = readQuota(root);
    } catch (e) {
        // The quota program is not installed.
        ignoreIoError(e);
    }
    if (!result.known) return { ...filesystem, quotaUnknown: /\busrquota\b/.test(mount.options) };
    return result.quota ? tightest([filesystem, result.quota]) : filesystem;
}

// ---------- what is in use ----------

// The item a path belongs to, or null for files shared by all Claude Code sessions.
// Claude Code keeps every session below one directory that is always in use, so each
// session there is an item of its own.
export function unitOf(rel) {
    const [top, group, session] = rel.split('/', 3);
    if (ASIDE_DIR.test(top)) return group ? `${top}/${group}` : null;
    if (top !== CLAUDE_DIR) return top;
    return session && (group === 's' || group.startsWith('-')) ? `${top}/${group}/${session}` : null;
}

// Drops the empty, "." and ".." parts that paths in command lines can have.
function normalize(rel) {
    const parts = [];
    for (const part of rel.split('/')) {
        if (part === '..') parts.pop();
        else if (part && part !== '.') parts.push(part);
    }
    return parts.join('/');
}

// Items that a path can mean. Nothing marks where a name ends ("work copy:/usr/bin"), so
// every possible end counts. Finding too many is fine, missing one is not.
function unitsAt(path, root) {
    const units = new Set();
    for (const { index } of path.matchAll(/[^\w./-]|$/g)) {
        const full = `/${normalize(path.slice(0, index))}`;
        const unit = full.startsWith(`${root}/`) && unitOf(full.slice(root.length + 1));
        if (unit) units.add(unit);
    }
    return units;
}

// Items named by absolute paths in any text: a link target, a command line, an
// environment, a memory map.
export function unitsIn(text, root) {
    const units = new Set();
    for (const tail of text.split(`${root}/`).slice(1)) {
        const path = tail.split('\0', 1)[0].slice(0, MAX_UNIT_PATH);
        for (const unit of unitsAt(`${root}/${path}`, root)) units.add(unit);
    }
    return units;
}

// Items named by relative paths in a command line, as in "cd /tmp; python3 project/x.py"
// or "--log=../tmp/my dir/log".
export function unitsInArguments(cmdline, cwd, root) {
    const units = new Set();
    const inside = `${cwd}/`.startsWith(`${root}/`);
    for (const arg of cmdline.split('\0')) {
        if (!inside && !arg.includes('..')) continue;
        // The start, or behind any ASCII character other than letters, digits and "-./_".
        for (const match of arg.matchAll(/(?:^|[\0-,:-@[-^`{-~])(?=[^/])/g)) {
            const start = match.index + match[0].length;
            const path = arg.slice(start, start + MAX_UNIT_PATH);
            for (const unit of unitsAt(`${cwd}/${path}`, root)) units.add(unit);
        }
    }
    return units;
}

export class UsedItems {
    units = new Set();
    parents = [];

    add(units) {
        for (const unit of units) this.units.add(unit);
    }

    // For a mount: of an item, of something in it, or of a directory of sessions.
    addTree(rel) {
        const unit = unitOf(rel);
        if (unit) this.units.add(unit);
        else this.parents.push(`${rel}/`);
    }

    has(path) {
        return this.units.has(path) || this.parents.some(parent => path.startsWith(parent));
    }
}

// Null when the process ended or belongs to another user.
function readLink(path) {
    try {
        return GLib.file_read_link(path);
    } catch (e) {
        if (e instanceof GLib.Error) return null;
        // GJS cannot return a target that is not valid UTF-8.
        const [, stdout] = Gio.Subprocess.new(['readlink', '-n', '--', path],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE).communicate(null, null);
        return new TextDecoder().decode(stdout.toArray());
    }
}

function unitsInUse(root) {
    const used = new UsedItems();
    const mark = text => used.add(unitsIn(text, root));

    const ownMounts = parseMounts(readProc('/proc/self/mountinfo'));
    for (const m of ownMounts) mark(m.point);

    const mountTables = new Set();
    const networks = new Set();
    for (const pid of listPids()) {
        const proc = `/proc/${pid}`;
        for (const link of ['root', 'exe', ...listDir(`${proc}/fd`).map(fd => `fd/${fd}`)])
            mark(readLink(`${proc}/${link}`) ?? '');
        const cwd = readLink(`${proc}/cwd`);
        if (cwd !== null) {
            mark(cwd);
            used.add(unitsInArguments(readProc(`${proc}/cmdline`), cwd, root));
        }
        // Sockets, listed per network namespace.
        const network = readLink(`${proc}/ns/net`);
        if (network !== null && !networks.has(network)) {
            networks.add(network);
            mark(readProc(`${proc}/net/unix`));
        }
        for (const name of ['cmdline', 'environ', 'maps']) mark(readProc(`${proc}/${name}`));
        mountTables.add(readProc(`${proc}/mountinfo`));
    }

    // Items mounted into containers, whose processes are usually not readable.
    const home = mountOf(root, ownMounts);
    const prefix = home.fsRoot.replace(/\/$/, '') + root.slice(home.point === '/' ? 0 : home.point.length);
    for (const table of mountTables) {
        for (const m of parseMounts(table)) {
            if (m.dev === home.dev && m.fsRoot.startsWith(`${prefix}/`))
                used.addTree(m.fsRoot.slice(prefix.length + 1));
        }
    }
    return used;
}

// Unix time at which the oldest running Claude Code started, Infinity if none runs.
function oldestClaudeStart() {
    const boot = Number(readProc('/proc/stat').match(/^btime (\d+)/m)?.[1]);
    let oldest = Infinity;
    for (const pid of listPids()) {
        if (!readProc(`/proc/${pid}/comm`).startsWith('claude')) continue;
        const stat = readProc(`/proc/${pid}/stat`);
        if (!stat) continue;
        // Field 22 in 1/100 s, counted from behind the name, which can contain spaces.
        const started = boot + Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / 100;
        // A time that cannot be read protects every scratchpad.
        oldest = Math.min(oldest, Number.isFinite(started) ? started : 0);
    }
    return oldest;
}

function createdAt(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('time::created',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        // 0 when the filesystem does not record it: assume the newest.
        return info.get_attribute_uint64('time::created') || Infinity;
    } catch (e) {
        ignoreIoError(e);
        return Infinity;
    }
}

// ---------- scan ----------

function* findRecords(root) {
    const child = Gio.Subprocess.new(
        ['find', root, '-mindepth', '1', '-xdev', '-printf', '%y %U %m %n %b %s %i %T@ %C@ %P\\0'],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const pipe = child.get_stdout_pipe();
    const decoder = new TextDecoder();
    let rest = new Uint8Array();
    for (;;) {
        const chunk = pipe.read_bytes(1 << 20, null).toArray();
        if (!chunk.length) break;
        const data = new Uint8Array(rest.length + chunk.length);
        data.set(rest);
        data.set(chunk, rest.length);
        const end = data.lastIndexOf(0);
        rest = data.slice(end + 1);
        if (end >= 0) yield* decoder.decode(data.subarray(0, end)).split('\0');
    }
    child.wait(null);
    // Status 1 only means that some files vanished or were unreadable. A find that was
    // stopped has missed files, which would make items look older than they are.
    if (!child.get_if_exited() || child.get_exit_status() > 1) throw new Error('find did not finish');
}

export function scan(root) {
    const units = new Map();
    const links = new Map();
    let total = 0;
    for (const record of findRecords(root)) {
        const [, type, uid, mode, linkCount, blocks, size, inode, mtime, ctime, rel] =
            record.match(/^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) ([^]*)$/);
        const path = unitOf(rel);
        let unit = units.get(path);
        if (!unit && path !== null) units.set(path, unit = { path, bytes: 0, changed: 0, keep: null, empty: true });
        if (rel === path) Object.assign(unit, { inode, mode: parseInt(mode, 8), isDir: type === 'd' });

        const bytes = Number(blocks) * 512;
        const linked = type !== 'd' && Number(linkCount) > 1;
        if (!linked) {
            total += bytes;
            if (unit) unit.bytes += bytes;
        } else {
            // Only freed with the last link, so credited to items below.
            let link = links.get(inode);
            if (!link) {
                links.set(inode, link = { count: Number(linkCount), bytes, units: new Map() });
                total += bytes;
            }
            link.units.set(path, (link.units.get(path) ?? 0) + 1);
        }
        if (!unit) continue;
        if (type === 'f' && Number(size) > 0) unit.empty = false;
        // ctime, because unpacked archives keep their old mtimes. Not with several hard
        // links: adding or removing one elsewhere changes it too.
        unit.changed = Math.max(unit.changed, Number(linked ? mtime : ctime));
        if (Number(uid) !== UID) unit.keep = 'other user';
        // find could not look inside, so newer files there would go unnoticed.
        else if (type === 'd' && (parseInt(mode, 8) & 0o500) !== 0o500) unit.keep ??= 'unreadable';
    }
    for (const link of links.values()) {
        for (const [path, count] of link.units) {
            if (count === link.count && path !== null) units.get(path).bytes += link.bytes;
        }
    }

    const used = unitsInUse(root);
    const claudeStart = oldestClaudeStart();
    for (const unit of units.values()) {
        if (SYSTEM_ENTRY.test(unit.path)) {
            unit.keep = 'system';
        } else if (unit.keep) {
            continue;
        } else if (unit.path.includes(REPLACEMENT_CHAR)) {
            // Not valid UTF-8, so the name cannot be passed on.
            unit.keep = 'unreadable name';
        } else if (used.has(unit.path)) {
            unit.keep = 'in use';
        } else if (claudeStart < Infinity && unit.path.startsWith(`${CLAUDE_DIR}/s/`) &&
            createdAt(`${root}/${unit.path}`) >= claudeStart - 10) {
            // A running session does not keep its scratchpad open, and the name does
            // not reveal the session. The margin covers clock rounding.
            unit.keep = 'in use';
        } else if (unit.empty) {
            // Nothing to gain, and these can be pipes, locks and IPC keys that running
            // programs do not hold open (clr-debug-pipe-*, qipc_*).
            unit.keep = 'empty';
        }
    }
    return { units: [...units.values()], links, total };
}

export function summarize({ units, links, total }, now, idleHours) {
    const unchangedSince = Math.floor(now - idleHours * 3600);
    // What an earlier cleanup could not finish is only deleted when picked by hand.
    const stale = units.filter(u => !u.keep && u.changed <= unchangedSince && !ASIDE_DIR.test(u.path.split('/', 1)[0]));
    const paths = new Set(stale.map(u => u.path));
    let bytes = stale.reduce((sum, u) => sum + u.bytes, 0);
    // Files linked from several stale items are freed when all of those go.
    for (const link of links.values()) {
        if (link.units.size < 2) continue;
        let count = 0;
        for (const [path, n] of link.units) if (paths.has(path)) count += n;
        if (count === link.count) bytes += link.bytes;
    }
    return {
        total,
        scannedAt: now,
        stale: { unchangedSince, bytes, items: stale.map(({ path, inode }) => ({ path, inode })) },
        largest: units.filter(u => !u.keep || u.keep === 'in use')
            .sort((a, b) => b.bytes - a.bytes).slice(0, LARGEST_COUNT)
            .map(({ path, inode, bytes, changed, keep }) => ({ path, inode, bytes, changed, keep })),
    };
}

// ---------- delete ----------

function move(from, to) {
    try {
        // Never replaces an existing file, and never falls back to copying.
        return Gio.File.new_for_path(from).move(Gio.File.new_for_path(to),
            Gio.FileCopyFlags.NOFOLLOW_SYMLINKS | Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE, null, null);
    } catch (e) {
        ignoreIoError(e);
        return false;
    }
}

function chmod(path, mode) {
    Gio.File.new_for_path(path).set_attribute_uint32('unix::mode', mode,
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
}

function identify(path) {
    const info = Gio.File.new_for_path(path).query_info(
        'unix::inode,unix::mode,unix::nlink,time::changed,time::changed-usec',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    return {
        inode: String(info.get_attribute_uint64('unix::inode')),
        mode: info.get_attribute_uint32('unix::mode') & 0o7777,
        links: info.get_attribute_uint32('unix::nlink'),
        ctime: info.get_attribute_uint64('time::changed') + info.get_attribute_uint32('time::changed-usec') / 1e6,
    };
}

// Removes the directories around an item that was set aside, unless something is left
// in them, which makes rmdir fail.
function removeParents(path, dir) {
    for (let parent = GLib.path_get_dirname(path); parent.length > dir.length; parent = GLib.path_get_dirname(parent))
        GLib.rmdir(parent);
}

// Moves items to a private directory. From then on nobody can start using them by
// path, so the checks that follow stay true while the items are deleted.
export function setAside(root, units) {
    const dir = `${root}/.tmp-cleaner-${GLib.uuid_string_random().slice(0, 6)}`;
    // Throws if it exists. Private before anything is in it, because the items can
    // come from a private directory.
    Gio.File.new_for_path(dir).make_directory(null);
    chmod(dir, 0o700);
    // The new place keeps the original path, should this be interrupted. A list in a file
    // would need space, which has run out when this is needed most.
    const targets = units.map((unit, i) => ({
        unit,
        from: `${root}/${unit.path}`,
        path: `${dir}/${i}/${unit.path}`,
        asideUnit: `${dir.slice(root.length + 1)}/${i}`,
    }));

    const aside = { dir, items: [], kept: 0, failed: 0 };
    for (const target of targets) {
        try {
            // Before the move, which changes the ctime.
            const before = identify(target.from);
            if (before.inode !== target.unit.inode) {
                aside.kept++;
                continue;
            }
            // A read-only directory cannot be moved.
            const locked = target.unit.isDir && !(before.mode & 0o200);
            if (locked) chmod(target.from, before.mode | 0o200);
            GLib.mkdir_with_parents(GLib.path_get_dirname(target.path), 0o700);
            if (move(target.from, target.path)) {
                aside.items.push({ ...target, before, locked });
            } else {
                aside.failed++;
                removeParents(target.path, dir);
                if (locked) chmod(target.from, before.mode);
            }
        } catch (e) {
            // Gone already.
            ignoreIoError(e);
        }
    }
    return aside;
}

// Returns false if something new has taken the place meanwhile. Uses mv, because only it
// can refuse to replace a file without a gap between looking and moving.
function putBack({ from, path, before, locked }) {
    run(['mv', '-n', '-T', '--', path, from]);
    if (exists(path)) return false;
    if (locked) chmod(from, before.mode);
    return true;
}

// Whether anything inside an item that was set aside is newer than the given time, by
// the same times as in scan(). Leaves out the ctime of the item itself, which moving changes and deleteAside()
// checks, and of hard-linked files, which changes with every link elsewhere.
export function changedSince(path, time) {
    const child = Gio.Subprocess.new(['find', path, '-xdev',
        '(', '!', '-type', 'd', '-links', '+1', '-newermt', `@${time}`,
        '-o', '(', '-type', 'd', '-o', '-links', '1', ')', '!', '-samefile', path, '-newerct', `@${time}`, ')',
        '-printf', 'x', '-quit'],
    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const [, stdout] = child.communicate_utf8(null, null);
    return !child.get_successful() || stdout !== '';
}

function remove(path) {
    const rm = ['rm', '-rf', '--one-file-system', '--', path];
    run(rm);
    if (!exists(path)) return true;
    // Read-only directories, such as Go's module cache, stop rm.
    run(['find', path, '-xdev', '-type', 'd', '!', '-perm', '-700', '-exec', 'chmod', 'u+rwx', '{}', ';']);
    run(rm);
    return !exists(path);
}

// Checks items that were set aside, puts back those that someone started to use, changed
// or replaced before the move, and deletes the rest.
export function deleteAside(root, { dir, items, kept, failed }, unchangedSince) {
    const isStale = ({ unit, path, before }) => {
        const own = unit.isDir || before.links === 1 ? before.ctime : 0;
        return own <= unchangedSince && identify(path).inode === unit.inode && !changedSince(path, unchangedSince);
    };
    let doomed = [];
    const left = [];
    try {
        const used = unitsInUse(root);
        doomed = items.filter(item => !used.has(item.unit.path) &&
            !used.has(item.asideUnit) && isStale(item));
    } finally {
        // All of them if a check failed.
        for (const item of items) {
            if (doomed.includes(item)) continue;
            if (putBack(item)) kept++;
            else left.push(item.path);
        }
    }
    for (const { path } of doomed) if (!remove(path)) left.push(path);
    for (const { path } of items) removeParents(path, dir);
    GLib.rmdir(dir);
    const deleted = doomed.filter(({ path }) => !left.includes(path)).length;
    return { deleted, kept, failed: failed + left.length, left };
}

// Checks every item again, because the list on screen can be old.
export function deleteUnits(root, { unchangedSince, items }) {
    if (!Number.isFinite(unchangedSince) || !Array.isArray(items)) throw new Error('invalid request');
    const wanted = new Map(items.map(({ path, inode }) => [path, inode]));
    const found = scan(root).units.filter(u => wanted.has(u.path));
    const stale = found.filter(u => !u.keep && u.changed <= unchangedSince && u.inode === wanted.get(u.path));
    const kept = found.length - stale.length;
    if (!stale.length) return { deleted: 0, kept, failed: 0, left: [] };
    const result = deleteAside(root, setAside(root, stale), unchangedSince);
    return { ...result, kept: result.kept + kept };
}

// ---------- command line ----------

function main([command, hours]) {
    const root = '/tmp';
    switch (command) {
    case 'scan': {
        // Taken before the walk, so that changes made during it count as newer.
        const now = Date.now() / 1000;
        if (!(Number(hours) > 0)) throw new Error('scan needs the idle hours');
        return { usage: usage(root), ...summarize(scan(root), now, Number(hours)) };
    }
    case 'delete': {
        const stdin = Gio.File.new_for_path('/dev/stdin').load_contents(null)[1];
        return deleteUnits(root, JSON.parse(new TextDecoder().decode(stdin)));
    }
    default:
        throw new Error('usage: tmp-cleaner.js scan <idle hours> | delete');
    }
}

// Not when imported by the tests.
if (GLib.filename_from_uri(import.meta.url)[0] === GLib.canonicalize_filename(system.programPath ?? '', null))
    print(JSON.stringify(main(ARGV)));
