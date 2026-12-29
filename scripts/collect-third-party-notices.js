const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || path.join(root, 'build', 'engine'));
const lines = ['WhatsApp Summary dependency notices (generated from the installed dependency tree and locked Rust source)', 'Each upstream component retains its own license. This inventory is not a legal opinion.', ''];
const gaps = [];
let npmCount=0, rustCount=0;
const supplementalRoot = path.join(root, 'docs','third-party-licenses-supplement');
const supp = JSON.parse(fs.readFileSync(path.join(supplementalRoot,'sources.json'),'utf8').replace(/^\uFEFF/,''));
const checksum = f => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const licenseFiles = d => fs.readdirSync(d,{withFileTypes:true}).filter(e=>e.isFile()&&/^(licen[cs]e|copying|notice|copyright|third[_-]party[_-]licenses)([-._a-z0-9]*)$/i.test(e.name)).map(e=>path.join(d,e.name));
function addText(file, label){lines.push('--- '+label+' ---',fs.readFileSync(file,'utf8'),'');}
function addSupplement(label){const matches=supp.filter(x=>x.file.startsWith(label+'-LICENSE'));for(const m of matches){const f=path.join(supplementalRoot,m.file);if(checksum(f).toLowerCase()!==m.sha256.toLowerCase())throw Error('Notice hash mismatch: '+m.file);addText(f,m.source);}return matches.length;}
for(const [key,base] of [['engine',out],['wa',path.join(out,'wa')]]) {
 const lock=JSON.parse(fs.readFileSync(path.join(base,'package-lock.json'),'utf8'));
 for(const [loc,meta] of Object.entries(lock.packages||{})){
  if(!loc||meta.dev)continue;
  const d=path.resolve(base,loc);
  if(!d.startsWith(path.resolve(base,'node_modules')+path.sep)||!fs.existsSync(path.join(d,'package.json')))continue;
  const pkg=JSON.parse(fs.readFileSync(path.join(d,'package.json'),'utf8'));
  npmCount++; lines.push('=== npm '+pkg.name+' '+pkg.version+' ===','Declared license: '+(pkg.license||meta.license||'UNKNOWN'),'Source package: '+(meta.resolved||'see lockfile'),'Repository: '+(typeof pkg.repository==='string'?pkg.repository:pkg.repository?.url||'not declared'),'');
  let files=licenseFiles(d);for(const f of files)addText(f,path.basename(f));if(pkg.name==='baileys-core' && !files.some(f=>/^LICENSE/i.test(path.basename(f)))){lines.push('The core package declares MIT in its metadata; the same exact upstream monorepo commit contains this MIT license for Baileys. Its bundled THIRD_PARTY_LICENSES.md is retained above.');if(!addSupplement('baileys-core'))gaps.push('baileys-core missing project MIT license text');}
  if(!files.length){
   if(pkg.name==='qrcode-generator' && addSupplement('qrcode-generator'))continue;
   if(pkg.name==='@tokenizer/token'&&fs.existsSync(path.join(d,'README.md'))){const readme=fs.readFileSync(path.join(d,'README.md'),'utf8');const i=readme.indexOf('(The MIT License)');if(i>=0){lines.push(readme.slice(i),'');continue;}}
   gaps.push('npm '+pkg.name+' '+pkg.version+' (declared '+(pkg.license||meta.license||'UNKNOWN')+', license text absent in published tarball)');
  }
 }
}
const target=process.platform==='win32'?'x86_64-pc-windows-msvc':process.platform==='darwin'?(process.arch==='arm64'?'aarch64-apple-darwin':'x86_64-apple-darwin'):null;
if(!target)throw Error('Unsupported packaging target');
const cargo=JSON.parse(execFileSync('cargo',['metadata','--locked','--filter-platform',target,'--manifest-path',path.join(root,'p2p-bridge','Cargo.toml'),'--format-version','1'],{encoding:'utf8',maxBuffer:32*1024*1024}));
const supplementMap={'iroh-base':'iroh','iroh-dns':'iroh','iroh-metrics-derive':'iroh-metrics','n0-error-macros':'n0-error','netwatch':'net-tools','portmapper':'net-tools','enum-assoc':'enum-assoc'};
for(const pkg of cargo.packages){if(!pkg.source)continue;const d=path.dirname(pkg.manifest_path);rustCount++;lines.push('=== Rust '+pkg.name+' '+pkg.version+' ===','Declared license: '+(pkg.license||'UNKNOWN'),'Source: https://crates.io/crates/'+pkg.name+'/'+pkg.version,'Repository: '+(pkg.repository||'not declared'),'');const files=licenseFiles(d);if(pkg.license_file){const f=path.resolve(d,pkg.license_file);if(f.startsWith(d+path.sep)&&fs.existsSync(f)&&!files.includes(f))files.push(f);}for(const f of files)addText(f,path.basename(f));if(!files.length){const label=supplementMap[pkg.name];if(pkg.name==='enum-assoc')lines.push('Upstream Cargo metadata expressly offers MIT OR Apache-2.0; Apache-2.0 terms are selected and included below. The crate and source commit provide no separate copyright notice.');if(label&&addSupplement(label))continue;gaps.push('Rust '+pkg.name+' '+pkg.version+' (declared '+(pkg.license||'UNKNOWN')+', license text absent in published crate)');}}
lines.push('=== Review required before public binary distribution ===',...(gaps.length?gaps:['No missing root-level license files identified.']), '', 'Electron/Chromium notices are included separately by Electron packaging. Baileys and its Rust/WASM core, libsignal and protococktail are identified by exact packages and source origins in wa/package-lock.json. The project source and build scripts must be supplied with public releases.');
fs.writeFileSync(path.join(out,'THIRD-PARTY-LICENSES.txt'),lines.join('\n'),'utf8');
console.log(JSON.stringify({npmPackages:npmCount,rustPackages:rustCount,reviewRequired:gaps}));
