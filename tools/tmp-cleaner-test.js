// Tests for tmp-cleaner.js. They only change a directory of their own:
//
//     gjs -m tools/tmp-cleaner-test.js

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import system from 'system';
import {
    changedSince, deleteAside, deleteUnits, parseQuota, scan, setAside, summarize, tightest, unitOf, unitsIn, unitsInArguments,
    UsedItems,
} from '../tmp-cleaner.js';

const UID = new Gio.Credentials().get_unix_user();
const CLAUDE = `claude-${UID}`;
const root = GLib.Dir.make_tmp('tmp-cleaner-test-XXXXXX');
const now = () => Date.now() / 1000;
const later = () => now() + 19 * 3600;
const has = path => GLib.file_test(`${root}/${path}`, GLib.FileTest.EXISTS);
const unit = path => scan(root).units.find(u => u.path === path);

const inodes = paths => {
    const { units } = scan(root);
    return paths.map(path => ({ path, inode: units.find(u => u.path === path)?.inode }));
};
const erase = (unchangedSince, paths) => deleteUnits(root, { unchangedSince, items: inodes(paths) });

function sh(script) {
    const [, , stderr, status] = GLib.spawn_sync(root, ['sh', '-ec', script], null,
        GLib.SpawnFlags.SEARCH_PATH, null);
    if (status !== 0) throw new Error(new TextDecoder().decode(stderr));
}

let failures = 0;
function check(name, actual, expected) {
    const [got, want] = [actual, expected].map(v => JSON.stringify(v));
    if (got !== want) failures++;
    print(got === want ? `ok   ${name}` : `FAIL ${name}: got ${got}, expected ${want}`);
}

const children = [];
function start(...argv) {
    // The pipe keeps `read` waiting.
    const child = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDIN_PIPE);
    children.push(child);
    GLib.usleep(200000);
    return child;
}

try {
    // --- parsing ---
    const quota = row => parseQuota('Disk quotas for user me (uid 1000): \n' +
        `     Filesystem  blocks   quota   limit   grace   files\n          tmpfs ${row}\n`);
    check('quota: normal', quota('100 150 200 0 5 0 0 0'), { used: 102400, limit: 204800 });
    check('quota: over the limit', quota('200* 150 200 0 5 0 0 0'), { used: 204800, limit: 204800 });
    check('quota: soft limit only', quota('100 150 0 0 5 0 0 0'), { used: 102400, limit: 153600 });
    check('quota: no limit', quota('100 0 0 0 5 0 0 0'), null);
    check('quota: none', parseQuota('Disk quotas for user me (uid 1000): none\n'), null);
    check('limit: least space left, not highest percentage',
        tightest([{ used: 70, limit: 100 }, { used: 10, limit: 20 }]), { used: 10, limit: 20 });
    check('item: top level', unitOf('a/b/c/d'), 'a');
    check('item: Claude scratchpad', unitOf(`${CLAUDE}/s/123/scratchpad/x`), `${CLAUDE}/s/123`);
    check('item: Claude tasks', unitOf(`${CLAUDE}/-home-me/abc/tasks`), `${CLAUDE}/-home-me/abc`);
    check('item: Claude shared files',
        [CLAUDE, `${CLAUDE}/x.lock`, `${CLAUDE}/s`, `${CLAUDE}/bash-edit-diff/1`].map(unitOf), [null, null, null, null]);
    const missing = (text, ...names) => names.filter(name => !unitsIn(text, '/tmp').has(name));
    check('items in text: lists, quotes, spaces, line breaks', [
        missing('A=/tmp/one:/tmp/two/x\0--f="/tmp/three"\0/tmp/my dir/f', 'one', 'two', 'three', 'my dir'),
        missing('PATH=/tmp/work copy:/usr/bin', 'work copy'),
        missing('/tmp/line\nbreak', 'line\nbreak'),
        missing('/tmp/a:b,c/f', 'a:b,c'),
        missing('1 /tmp/x y\n2 /tmp/z\n', 'x y', 'z'),
        missing(`D=/tmp/${CLAUDE}/s/42:/x`, `${CLAUDE}/s/42`),
    ].flat(), []);
    check('items in text: unusual paths',
        [...unitsIn('/tmp//one/x\0/tmp/./two\0/tmp/x/../three\0/tmp/', '/tmp')], ['one', 'two', 'three']);

    const relative = (args, cwd) => [...unitsInArguments(args, cwd, '/tmp')];
    check('items in arguments: relative to /tmp', relative('python3\0project/build.py', '/tmp').includes('project'), true);
    check('items in arguments: option with a space', relative('x\0--log=./test dir/a', '/tmp').includes('test dir'), true);
    check('items in arguments: other scripts', relative('x\0--log=작업 폴더/log\0메모', '/tmp').filter(u => /^(작업 폴더|메모)$/.test(u)), ['작업 폴더', '메모']);
    check('items in arguments: from elsewhere', relative('x\0--log=../tmp/one/a', '/home').includes('one'), true);
    check('items in arguments: others are ignored', relative('x\0project/build.py\0/usr/lib/../x', '/home'), []);

    const mounted = new UsedItems();
    mounted.addTree('');
    mounted.addTree('data/sub');
    mounted.addTree(`${CLAUDE}/-p`);
    check('a mounted directory protects what is in it',
        ['data', `${CLAUDE}/-p/u1`, `${CLAUDE}/-p2/u1`, 'other'].map(p => mounted.has(p)), [true, true, false, false]);

    // --- age ---
    sh('mkdir -p old/deep fresh "sp ace"; echo x | tee old/deep/f fresh/f > "sp ace/f"; touch -d "3 days ago" old/deep/f fresh/f fresh');
    check('an old mtime alone does not make an item old', now() - unit('fresh').changed < 60, true);
    check('nothing is stale yet', summarize(scan(root), now(), 18).stale.items.map(i => i.path), []);
    check('everything is stale after 19 h', summarize(scan(root), later(), 18).stale.items.map(i => i.path).sort(), ['fresh', 'old', 'sp ace']);

    sh('mkdir -p empty/dir; touch lock; mkfifo pipe');
    check('empty items are left alone', ['empty', 'lock', 'pipe'].map(p => unit(p).keep), Array(3).fill('empty'));
    sh('mkdir -p hidden/dir; echo x > hidden/f; chmod 300 hidden/dir');
    check('items that cannot be searched are kept', unit('hidden').keep, 'unreadable');
    sh('chmod 700 hidden/dir');

    // --- hard links ---
    sh('mkdir a b; head -c 1048576 /dev/zero > a/big; touch -d "2 days ago" a/big; ln a/big b/big; sync a/big');
    check('a shared file is credited to neither item', ['a', 'b'].map(p => unit(p).bytes < 1e6), [true, true]);
    check('a shared file is freed with all its items', summarize(scan(root), later(), 18).stale.bytes >= 1048576, true);
    const { changed } = unit('a');
    GLib.usleep(50000);
    sh('ln a/big b/big2; rm b/big2');
    check('links added or removed elsewhere are not a change', unit('a').changed, changed);
    sh('rm b/big');
    check('the last link is credited', unit('a').bytes >= 1048576, true);

    // --- in use ---
    sh('mkdir cwd fd arg env sock dots rel relopt; echo x > fd/f');
    start('sh', '-c', `cd ${root}/cwd && exec sleep 60`);
    start('sh', '-c', `exec sleep 60 < ${root}/fd/f`);
    start('sh', '-c', 'read x', `--dir=${root}/arg/x`);
    start('env', `FOO=${root}/env`, `BAR=${root}/.//dots`, 'sleep', '60');
    start('sh', '-c', `cd ${root}; exec sh -c 'read x' rel/build.sh --out=./relopt/x`);
    const listener = new Gio.SocketService();
    listener.add_address(Gio.UnixSocketAddress.new(`${root}/sock/s`),
        Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
    check('items of running processes are in use',
        ['cwd', 'fd', 'arg', 'env', 'sock', 'dots', 'rel', 'relopt'].map(p => unit(p).keep), Array(8).fill('in use'));
    check('other items are not', unit('old').keep, null);

    // --- delete ---
    const all = scan(root).units.map(u => u.path);
    check('items changed since are kept', erase(now() - 3600, all),
        { deleted: 0, kept: all.length, failed: 0, left: [] });
    for (const unchangedSince of [undefined, null, 'x']) {
        let error = null;
        try {
            erase(unchangedSince, all);
        } catch (e) {
            error = e.message;
        }
        check(`refused without a valid time: ${unchangedSince}`, error, 'invalid request');
    }
    sh('mkdir -p outside gomod/pkg; echo x > outside/f; ln -s ../outside old/link; ln -s /nonexistent old/dangling; ' +
        'echo x > gomod/pkg/f; chmod 555 gomod/pkg gomod');
    check('unknown, nested and escaping paths are ignored',
        erase(later(), ['nope', 'old/deep', '../x', '.', '', '/etc']),
        { deleted: 0, kept: 0, failed: 0, left: [] });
    check('stale items go, items in use stay',
        erase(later(), ['old', 'sp ace', 'gomod', 'cwd', 'sock', 'pipe']),
        { deleted: 3, kept: 3, failed: 0, left: [] });
    check('files on disk', ['old', 'sp ace', 'gomod', 'cwd', 'sock', 'pipe', 'fresh', 'outside/f'].filter(has),
        ['cwd', 'sock', 'pipe', 'fresh', 'outside/f']);

    sh('mkdir p q; echo x > p/f; ln p/f q/f');
    GLib.usleep(50000);
    const cutoff = now();
    GLib.usleep(50000);
    sh('ln p/f fresh/link; rm fresh/link');
    check('links elsewhere do not count as a late change', changedSince(`${root}/p`, cutoff), false);
    check('linked items go together', erase(cutoff, ['p', 'q']),
        { deleted: 2, kept: 0, failed: 0, left: [] });
    check('a late new file counts', (sh('touch -d "2 days ago" outside/new'), changedSince(`${root}/outside`, cutoff)), true);
    check('a late write counts', (sh('echo y > a/big'), changedSince(`${root}/a`, cutoff)), true);
    sh('mkdir kept; echo x > kept/f');
    const written = now();
    GLib.usleep(50000);
    sh('echo y > kept/f; touch -d "2 days ago" kept/f');
    check('a late write that keeps the old mtime counts', changedSince(`${root}/kept`, written), true);
    check('an unusable time counts as changed', changedSince(`${root}/a`, 'x'), true);
    sh('mkdir new; echo x > new/f');
    check('an item made just before the scan can be deleted',
        erase(summarize(scan(root), now(), 18).scannedAt, ['new']),
        { deleted: 1, kept: 0, failed: 0, left: [] });

    const long = `${CLAUDE}/-${'p'.repeat(210)}/01234567-89ab-cdef-0123-456789abcdef`;
    sh(`mkdir -p future ${long}/empty; echo x | tee ${long}/f > future/f; touch -d "next year" future/f`);
    check('long session paths and future mtimes are no obstacle', erase(now() + 1, ['future', long]),
        { deleted: 2, kept: 0, failed: 0, left: [] });
    check('nothing is left behind', scan(root).units.filter(u => u.path.startsWith('.tmp-cleaner')), []);
    sh('mkdir swap; echo x > swap/f');
    const [chosen] = inodes(['swap']);
    sh('mv swap swap.old; mkdir swap; echo other > swap/f');
    check('another item under the same name is kept', deleteUnits(root, { unchangedSince: later(), items: [chosen] }),
        { deleted: 0, kept: 1, failed: 0, left: [] });

    // --- things that happen between the scan and the move ---
    sh('mkdir -p r1 r2 r3 r4 r5/ro; echo x | tee r1/f r2/f r3/f r4/f r5/ro/f > r6; touch -d "2 days ago" r6; chmod 555 r5/ro r5');
    GLib.usleep(50000);
    const scanned = now();
    const names = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
    const picked = names.map(unit);
    GLib.usleep(50000);
    start('sh', '-c', `cd ${root}/r1 && exec sleep 60`);
    sh('echo y > r2/f; echo x > r3/new; touch -d "2 days ago" r3/new r3');
    sh('echo other > r6.new; touch -d "2 days ago" r6.new; mv r6.new r6');
    const aside = setAside(root, picked);
    check('items set aside are gone from their place, a replaced one is not touched', names.filter(has), ['r6']);
    check('they are private', Gio.File.new_for_path(aside.dir).query_info('unix::mode', 0, null).get_attribute_uint32('unix::mode') & 0o777, 0o700);
    sh('mkdir r4; echo new > r4/f; mkdir r2; echo new > r2/new');
    start('env', `X=${aside.items[4].path}`, 'sleep', '60');
    check('only the untouched item is deleted', deleteAside(root, aside, scanned), { deleted: 1, kept: 4, failed: 1, left: [aside.items[1].path] });
    check('an item whose place was taken stays set aside under its name',
        [aside.items[1].path.slice(aside.dir.length), has(`${aside.items[1].path.slice(root.length + 1)}/f`), has('r2/new')],
        ['/1/r2', true, true]);
    check('it is not cleaned up later', summarize(scan(root), later(), 18).stale.items.some(i => i.path.startsWith('.tmp')), false);
    check('the others are back in place',
        ['r1/f', 'r3/f', 'r3/new', 'r4/f', 'r5/ro/f', 'r6'].filter(p => !has(p)), []);
    check('a read-only item is read-only again', unit('r5').mode, 0o555);
    check('a read-only item can be deleted', erase(later(), ['r5']),
        { deleted: 1, kept: 0, failed: 0, left: [] });
    check('nothing else is left behind', scan(root).units.filter(u => u.path.startsWith('.tmp-cleaner')).length, 1);

    // --- Claude Code sessions ---
    sh(`mkdir -p ${CLAUDE}/-p/u1/tasks ${CLAUDE}/-p/u2/tasks; echo x | tee ${CLAUDE}/-p/u1/f ${CLAUDE}/-p/u2/f > ${CLAUDE}/x.lock; cp "$(command -v sh)" claude`);
    start('sh', '-c', `exec sleep 60 < ${root}/${CLAUDE}/-p/u1/tasks`);
    // A name in Latin-1, open in a running process.
    sh('mkdir latin; echo x > "latin/$(printf "\\351")"');
    start('sh', '-c', `exec sleep 60 < "${root}/latin/$(printf '\\351')"`);
    check('names that are not UTF-8 are handled', unit('latin').keep, 'in use');
    check('a session is in use by itself', ['u1', 'u2'].map(u => unit(`${CLAUDE}/-p/${u}`).keep), ['in use', null]);
    start(`${root}/claude`, '-c', 'read x');
    sh(`mkdir -p ${CLAUDE}/s/2/scratchpad`);
    check('a scratchpad newer than a running claude is in use', unit(`${CLAUDE}/s/2`).keep, 'in use');
} finally {
    for (const child of children) child.force_exit();
    GLib.spawn_sync(null, ['rm', '-rf', '--', root], null, GLib.SpawnFlags.SEARCH_PATH, null);
}
print(failures ? `${failures} failed` : 'all passed');
system.exit(failures ? 1 : 0);
