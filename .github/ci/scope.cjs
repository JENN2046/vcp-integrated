'use strict';
const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');

// Compare the actual merge tree with its first parent. No API pagination,
// rename heuristic, or interpolation of PR filenames into workflow commands.
function changedFiles(base, head) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const parents = git('show', '-s', '--format=%P', 'HEAD').trim();
    if (parents !== base + ' ' + head) throw Error('Unexpected PR merge parents');
    return git('diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', 'HEAD^1', 'HEAD').split('\0').filter(Boolean);
}

function plan(files) {
    const any = re => files.some(file => re.test(file));
    const changed = files.filter(f => !/^(?:docs\/.*\.md|README\.md)$/.test(f));
    if (files.length && !changed.length) return { integration:false, startup:false, candidate:false, installer:false, rollback:false, sensitive:false };

    const infrastructure = any(/^\.github\/(ci\/|workflows\/)/);
    const unknown = !files.length || changed.some(f => !/^(?:apps\/(?:desktop|server|mobile)\/|tests\/|scripts\/|deploy\/|packages\/|provenance\/|\.github\/)/.test(f));
    const full = infrastructure || unknown;
    const rollback = full || any(/^apps\/desktop\/(?!tests\/|docs\/)(?:rust_chat_data_service\/|migration\/|modules\/services\/chatDataService\/|scripts\/(?:verify-cds-rollback|vcpchat-cds-upgrade|stage-cds-continuity)|.*(?:history|profile|migration|rollback|storage|database|sqlite|schema\.sql))/i);
    const installer = full || any(/^apps\/desktop\/(?:apps\/bootstrap-installer\/|launchers\/|modules\/bootstrap\/|scripts\/(?:vcpchat-.*\.mjs|package-portable-installer\.mjs)|package(-lock)?\.json$)/);
    const candidate = rollback || installer || any(/^(?:packages\/|provenance\/|scripts\/(?:build|dependencies|verify-|package-|daily-mac\/|cloud-mac\/|unified\/)|apps\/server\/scripts\/build_rust_plugin\.js)/) ||
        changed.some(f => f.startsWith('apps/desktop/') &&
            !/^apps\/desktop\/(?:tests\/|docs\/|styles\/.*\.css$|(?:renderer\.js|style\.css|main\.html)$|(?:modules\/(?:chat|ui-system|renderer)\/|[A-Za-z]+modules\/).*\.(?:m?js|html|css)$)/.test(f));
    // Skip platform startup only for isolated tests or server-only work with
    // no shared transport, device or desktop lifecycle inputs.
    const startup = candidate || changed.some(f => !/^(?:tests\/(?:native|collaboration)\/|apps\/server\/(?:modules\/|tests\/|Plugin\/))/.test(f) ||
        /(?:nativeSync|desktop|pair|transport|bootstrap|protocol|ipc|websocket|startup|profile)/i.test(f));
    const sensitive = full || rollback || any(/^(?:apps\/server\/|packages\/|scripts\/|deploy\/|apps\/desktop\/(?:main\.|desktop-entry|modules\/|preload|scripts\/|rust_chat_data_service\/))/) ||
        any(/(?:activity|authori|assent|boundar|commitment|effect|fence|r3-|recover|approv|grant|pair|signing|history|permission|credential|session|trusted|fixtures\/)/i);
    return { integration:true, startup, candidate, installer, rollback, sensitive };
}

if (require.main === module) {
    let files = [];
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
        try { files = changedFiles(process.env.BASE_SHA, process.env.HEAD_SHA); }
        catch { console.warn('Cannot prove PR scope. Running full validation.'); }
    }
    // Push validates the actual main build. Distribution archives are PR or manual only.
    const checks = process.env.GITHUB_EVENT_NAME === 'push'
        ? { integration:true, startup:true, candidate:false, installer:false, rollback:false, sensitive:true }
        : plan(files);
    console.log('CI scope', checks);
    for (const [key, value] of Object.entries(checks)) appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
}
module.exports = { plan, changedFiles };
