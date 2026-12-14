'use strict';
// Use only the module shipped in the archive and a newly created fixture home.
const [resources,profile,action]=process.argv.slice(2);
const assert=require('node:assert/strict');
const path=require('node:path');
assert(/^\/private\/tmp\/vcr-[a-zA-Z0-9]+\/p$/.test(profile));
const m=require(path.join(resources,'app.asar/modules/services/browserShare/registration.cjs'));
const l=m.layout({home:path.dirname(profile),profile,daily:false,resources});
if(action==='enable')m.prepare(l);
else if(action==='disable')m.unregister(l);
else throw Error('unknown action');
assert.equal(m.inspect(l).registered,action==='enable');
