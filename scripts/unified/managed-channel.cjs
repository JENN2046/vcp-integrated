'use strict';
// Host side of the existing model bridge. Forward this private socket only
// to the dedicated guest user's /run/user/<uid>/cold3-model.sock via SSH.
// No identity, trust or scheduling decisions are served by this process.
const fs=require('node:fs'),path=require('node:path');
const {relay}=require('./relay.cjs');
process.umask(0o077);
const dir=process.argv[2];
if(!dir||!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)throw Error('Private socket directory required');
const st=fs.lstatSync(dir);
if(!st.isDirectory()||st.uid!==process.getuid()||st.mode&0o077)throw Error('Not private');
const {server}=relay({managed:true});
server.listen(path.join(dir,'newapi.sock'));
function stop(){server.close();server.closeAllConnections()}
process.once('SIGTERM',stop).once('SIGINT',stop);
