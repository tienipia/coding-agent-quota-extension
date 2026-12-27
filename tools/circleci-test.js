// Tests the CircleCI part of extension.js against a fake API on localhost:
//
//     gjs -m tools/circleci-test.js
//
// extension.js imports modules that only exist inside GNOME Shell, so this loads a
// copy in which they are replaced by stubs and the API address by the fake one.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import system from 'system';

const MIN = 60_000;
const TOKEN = 'test-token';

const dir = GLib.dir_make_tmp('circleci-test-XXXXXX');
GLib.setenv('XDG_CONFIG_HOME', dir, true);
const configPath = `${dir}/coding-agent-quota/config.json`;
GLib.mkdir_with_parents(GLib.path_get_dirname(configPath), 0o700);

function writeConfig(config) {
    GLib.file_set_contents(configPath, typeof config === 'string' ? config : JSON.stringify(config));
}

// ---------- fake API ----------

let routes = {};
let requests = [];

const server = new Soup.Server();
server.add_handler(null, (_server, msg) => {
    const uri = msg.get_uri();
    const path = uri.get_path() + (uri.get_query() ? `?${uri.get_query()}` : '');
    requests.push(path);
    const authorized = msg.get_request_headers().get_one('Circle-Token') === TOKEN;
    const route = authorized ? routes[path] ?? { status: 404 } : { status: 401 };
    for (const [name, value] of Object.entries(route.headers ?? {}))
        msg.get_response_headers().append(name, value);
    msg.set_status(route.status ?? 200, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY,
        new TextEncoder().encode(JSON.stringify(route.body ?? {})));
});
server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const api = `http://127.0.0.1:${server.get_uris()[0].get_port()}`;

const ago = ms => new Date(Date.now() - ms).toISOString();

function pipeline(id, minutesAgo, extra = {}) {
    return {
        id, number: 1, state: 'created', created_at: ago(minutesAgo * MIN),
        project_slug: 'gh/acme/shop',
        vcs: { target_repository_url: 'https://github.com/acme/shop', branch: 'main' },
        ...extra,
    };
}

function workflow(status, minutesAgo, extra = {}) {
    const open = ['running', 'failing', 'on_hold'].includes(status);
    return {
        id: `w-${status}`, name: 'build', status, project_slug: 'gh/acme/shop',
        created_at: ago(minutesAgo * MIN), stopped_at: open ? null : ago(0), ...extra,
    };
}

function run(minutes, extra = {}) {
    return { status: 'success', duration: minutes * 60, branch: 'main', ...extra };
}

const RUNS = '/insights/gh/acme/shop/workflows/build?all-branches=true';

// One organization with one pipeline that has the given workflows.
function serve(workflows, runs, pipelineExtra) {
    routes = {
        '/me/collaborations': { body: [{ slug: 'gh/acme' }] },
        '/pipeline?org-slug=gh%2Facme': { body: { items: [pipeline('p1', 3, pipelineExtra)] } },
        '/pipeline/p1/workflow': { body: { items: workflows } },
        [RUNS]: { body: { items: runs } },
    };
    requests = [];
}

// ---------- extension.js with stubs ----------

async function loadExtension() {
    const root = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
    const [, bytes] = GLib.file_get_contents(`${root}/extension.js`);
    let source = new TextDecoder().decode(bytes);
    const replace = (from, to) => {
        if (!source.match(from)) throw new Error(`extension.js no longer contains ${from}`);
        source = source.replace(from, to);
    };
    replace(/^import St from .*$/m, 'const St = {};');
    replace(/^import Clutter from .*$/m, 'const Clutter = {};');
    replace(/^import \* as Main from .*$/m, 'const Main = {};');
    replace(/^import \* as PanelMenu from .*$/m, 'const PanelMenu = { Button: GObject.registerClass(class Button extends GObject.Object {}) };');
    replace(/^import \* as PopupMenu from .*$/m, 'const PopupMenu = {};');
    replace(/^import \{ Extension \} from .*$/m, 'class Extension {}');
    replace(/^const CIRCLE_API = .*$/m, `const CIRCLE_API = '${api}';`);
    source += '\nexport { getCircleBuilds, fmtCircleBuild, fmtCirclePanel, parseToolConfig, DEFAULT_CONFIG };\n';
    GLib.file_set_contents(`${dir}/extension-under-test.js`, source);
    return import(`file://${dir}/extension-under-test.js`);
}

// ---------- tests ----------

let failures = 0;

function equal(actual, expected, what) {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a === b) return;
    failures++;
    console.log(`  FAIL ${what}: got ${a}, expected ${b}`);
}

function throws(run, pattern, what) {
    try {
        run();
    } catch (e) {
        equal(pattern.test(e.message), true, `${what} (${e.message})`);
        return;
    }
    equal('no error', String(pattern), what);
}

const { getCircleBuilds, fmtCircleBuild, fmtCirclePanel, parseToolConfig, DEFAULT_CONFIG } =
    await loadExtension();
const session = new Soup.Session({ timeout: 5 });

// Removing the token makes the extension forget everything it knows.
async function reset() {
    writeConfig({});
    await getCircleBuilds(session);
    writeConfig({ circleci: { token: TOKEN } });
}

const tests = {
    async 'without a token nothing is requested'() {
        serve([], []);
        for (const config of [{}, { circleci: {} }, { circleci: { token: ' ' } }, '{ broken']) {
            writeConfig(config);
            equal(await getCircleBuilds(session, true), null, JSON.stringify(config));
        }
        equal(requests, [], 'requests');
    },

    async 'a running workflow gets the median of recent successful runs'() {
        serve([workflow('running', 3), workflow('success', 3)],
            [run(9), run(1, { status: 'failed' }), run(8), run(30)]);
        const { builds, error } = await getCircleBuilds(session, true);
        equal(error, undefined, 'error');
        equal(builds.length, 1, 'builds');
        const { name, branch, workflow: title, typicalMs, failing } = builds[0];
        equal([name, branch, title, typicalMs, failing], ['shop', 'main', 'build', 9 * MIN, false], 'build');
    },

    async 'runs of the same branch are preferred when there are enough'() {
        serve([workflow('running', 1)],
            [run(20, { branch: 'dev' }), run(21, { branch: 'dev' }), run(22, { branch: 'dev' }), run(23, { branch: 'dev' }),
                run(5), run(6), run(7)]);
        equal((await getCircleBuilds(session, true)).builds[0].typicalMs, 6 * MIN, 'main');
        await reset();
        serve([workflow('running', 1)], [run(20, { branch: 'dev' }), run(21, { branch: 'dev' }), run(5)]);
        equal((await getCircleBuilds(session, true)).builds[0].typicalMs, 20 * MIN, 'all branches');
    },

    async 'the build that finishes first comes first'() {
        serve([workflow('running', 1, { name: 'new' }), workflow('running', 1), workflow('running', 1, { name: 'fast' })],
            [run(9)]);
        routes[RUNS.replace('build', 'fast')] = { body: { items: [run(5)] } };
        const { builds } = await getCircleBuilds(session, true);
        equal(builds.map(b => b.workflow), ['fast', 'build', 'new'], 'order');
    },

    async 'a build is shown without an estimate when there is no history'() {
        serve([workflow('failing', 1)], []);
        delete routes[RUNS];
        const { builds, error } = await getCircleBuilds(session, true);
        equal(error, undefined, 'error');
        equal([builds[0].typicalMs, builds[0].failing], [null, true], 'build');
    },

    async 'finished pipelines are not requested every time, unfinished ones are'() {
        serve([workflow('success', 5)], []);
        equal((await getCircleBuilds(session, true)).builds, [], 'finished');
        requests = [];
        await getCircleBuilds(session, false);
        equal(requests, ['/pipeline?org-slug=gh%2Facme'], 'finished');
        await getCircleBuilds(session, true);
        equal(requests.includes('/pipeline/p1/workflow'), true, 'forced');
        for (const workflows of [[workflow('running', 5)], [workflow('on_hold', 5)], []]) {
            serve(workflows, []);
            await getCircleBuilds(session, true);
            requests = [];
            await getCircleBuilds(session, false);
            equal(requests.includes('/pipeline/p1/workflow'), true, workflows[0]?.status ?? 'no workflows yet');
        }
    },

    async 'old pipelines and pipelines with a broken config are skipped'() {
        for (const extra of [{ created_at: ago(25 * 60 * MIN) }, { state: 'errored' }]) {
            serve([workflow('running', 1)], [], extra);
            equal((await getCircleBuilds(session, true)).builds, [], JSON.stringify(extra));
            equal(requests.includes('/pipeline/p1/workflow'), false, 'request');
        }
    },

    async 'organizations without CircleCI are ignored'() {
        serve([workflow('running', 1)], [run(5)]);
        routes['/me/collaborations'] = { body: [{ slug: 'gh/nobody' }, { slug: 'gh/acme' }] };
        const { builds, error } = await getCircleBuilds(session, true);
        equal([builds.length, error], [1, undefined], 'result');
    },

    async 'a failed refresh keeps the last builds and says why'() {
        serve([workflow('running', 1)], [run(5)]);
        await getCircleBuilds(session, true);
        routes['/pipeline?org-slug=gh%2Facme'] = { status: 500 };
        const { builds, error } = await getCircleBuilds(session, false);
        equal([builds.length, error], [1, 'HTTP 500'], 'result');
    },

    async 'Retry-After is respected'() {
        serve([workflow('running', 1)], [run(5)]);
        await getCircleBuilds(session, true);
        routes['/pipeline?org-slug=gh%2Facme'] = { status: 429, headers: { 'Retry-After': '120' } };
        equal((await getCircleBuilds(session, false)).error, 'HTTP 429', 'first');
        requests = [];
        const { builds, error } = await getCircleBuilds(session, true);
        equal([builds.length, error.startsWith('rate-limited until ')], [1, true], 'second');
        equal(requests, [], 'requests');
    },

    async 'a rejected token is reported, a new one works at once'() {
        serve([workflow('running', 1)], [run(5)]);
        writeConfig({ circleci: { token: 'wrong' } });
        const rejected = await getCircleBuilds(session, false);
        equal([rejected.builds, rejected.tokenProblem], [[], true], 'rejected');
        equal(rejected.error.includes('wrong'), false, 'the token is not in the message');
        writeConfig({ circleci: { token: TOKEN } });
        const { builds, tokenProblem } = await getCircleBuilds(session, false);
        equal([builds.length, tokenProblem], [1, undefined], 'accepted');
    },

    async 'a token without organizations is a problem, not "no builds"'() {
        serve([workflow('running', 1)], [run(5)]);
        routes['/me/collaborations'] = { body: [] };
        const { builds, tokenProblem, error } = await getCircleBuilds(session, false);
        equal([builds, tokenProblem, /no organizations/.test(error)], [[], true, true], 'none');
        routes['/me/collaborations'] = { body: [{ slug: 'gh/acme' }] };
        equal((await getCircleBuilds(session, false)).builds.length, 1, 'joined one');
    },

    'build texts'() {
        const now = Date.UTC(2026, 0, 1);
        const build = (elapsed, typical) => ({
            workflow: 'build', startedAt: now - elapsed * MIN, typicalMs: typical && typical * MIN,
        });
        const texts = (...args) => {
            const { left, percent, detail } = fmtCircleBuild(build(...args), now);
            return [left, percent, detail.replace(/\d\d:\d\d|\d\d-\d\d \d\d:\d\d/, 'TIME')];
        };
        equal(texts(3, 12), ['~9m left', 25, 'build · done about TIME · usually 12m'], 'on time');
        equal(texts(11.5, 12), ['~1m left', 1150 / 12, 'build · done about TIME · usually 12m'], 'last minute');
        equal(texts(15, 12), ['3m over', 100, 'build · running 15m · usually 12m'], 'late');
        equal(texts(12.5, 12), ['any moment', 100, 'build · running 12m · usually 12m'], 'just late');
        equal(texts(0.5, 0.75), ['~1m left', 100 * 30 / 45, 'build · done about TIME · usually 45s'], 'short');
        equal(texts(3, null), ['running', null, 'build · running 3m · no earlier runs to compare'], 'no history');
    },

    'panel text is the next build to finish'() {
        const now = Date.UTC(2026, 0, 1);
        const build = (elapsed, typical) => ({ startedAt: now - elapsed * MIN, typicalMs: typical && typical * MIN });
        equal(fmtCirclePanel([build(3, 12)], now), '9m', 'one');
        equal(fmtCirclePanel([build(3, 7), build(3, 12), build(3, null)], now), '4m +2', 'several');
        equal(fmtCirclePanel([build(15, 12)], now), 'soon', 'late');
        equal(fmtCirclePanel([build(3, null)], now), '…', 'no history');
    },

    'config'() {
        const names = text => parseToolConfig(text).map(t => t.name);
        const defaults = DEFAULT_CONFIG.tools.map(t => t.name);
        equal(names(JSON.stringify(DEFAULT_CONFIG)), defaults, 'default file');
        equal(names('{"circleci":{"token":"x"}}'), defaults, 'only a token');
        equal(names('{"tools":[]}'), [], 'no tools');
        throws(() => names('{"tools":{}}'), /"tools" must be an array/, 'tools');
        throws(() => names('null'), /"tools" must be an array/, 'null');
        for (const circleci of ['"x"', '{"token":5}', '{}', '[]'])
            throws(() => names(`{"circleci":${circleci}}`), /"circleci\.token" must be a string/, circleci);
    },
};

for (const [name, test] of Object.entries(tests)) {
    const before = failures;
    try {
        await reset();
        await test();
    } catch (e) {
        failures++;
        console.log(`  ERROR ${e}\n${e.stack}`);
    }
    console.log(`${failures === before ? 'ok  ' : 'FAIL'} ${name}`);
}

for (const path of [configPath, GLib.path_get_dirname(configPath), `${dir}/extension-under-test.js`, dir])
    Gio.File.new_for_path(path).delete(null);
system.exit(failures ? 1 : 0);
