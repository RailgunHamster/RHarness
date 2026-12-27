/** Build both clients from the same native shell. No workspace URLs or credentials are packaged. */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)
const dir = resolve('.artifacts/apps')
const output = join(dir, 'release')
mkdirSync(output, { recursive: true })
const work = mkdtempSync(join(dir, 'build-'))
const run = (bin, args, options) => execFileSync(bin, args, { windowsHide: true, stdio: 'inherit', ...options })
const cmd = name => process.platform === 'win32' ? name + '.exe' : name
const env = process.env
// Second precision from 2025 keeps the code increasing past the old Unix-minute scheme.
const build = String(Math.max(Math.floor(Date.now() / 60000), Math.floor((Date.now() - Date.UTC(2025,0,1)) / 1000)))
const products = existsSync('src/server/standalone.ts') ? ['RTeam', 'RHarness'] : ['RTeam']
const only = process.argv.slice(2)
const enabled = platform => !only.length || only.includes(platform)
const blocks = product => product === 'RTeam' ? [[10,12,38,18],[21,18,27,36]] : [[11,12,17,36],[31,12,37,36],[17,21,31,27]]
const color = product => product === 'RTeam' ? '24538F' : '106A5C'

function icon(product, path) {
  // Windows ICO, 48 px BGRA with a 1-bit mask.
  const pixels = 48 * 48 * 4
  const buf = Buffer.alloc(22 + 40 + pixels + 48 * 8)
  buf.writeUInt16LE(1,2); buf.writeUInt16LE(1,4); buf[6] = buf[7] = 48
  buf.writeUInt16LE(1,10); buf.writeUInt16LE(32,12); buf.writeUInt32LE(buf.length - 22,14); buf.writeUInt32LE(22,18)
  buf.writeUInt32LE(40,22); buf.writeUInt32LE(48,26); buf.writeUInt32LE(96,30)
  buf.writeUInt16LE(1,34); buf.writeUInt16LE(32,36); buf.writeUInt32LE(pixels,42)
  for (let y=0;y<48;y++) for (let x=0;x<48;x++) {
    const mark = blocks(product).some(([a,b,c,d]) => a<=x && x<c && b<=y && y<d)
    const rounded = Math.hypot(Math.max(0,Math.abs(x-23.5)-13),Math.max(0,Math.abs(y-23.5)-13)) < 11
    buf.writeUInt32LE(rounded ? (mark ? 0xffffffff : parseInt('ff'+color(product),16)) : 0,62+((47-y)*48+x)*4)
  }
  writeFileSync(path,buf)
}

function windows(product) {
  const app = join(work, product)
  mkdirSync(app)
  icon(product, join(app,'icon.ico'))
  run('dotnet', ['publish','apps/windows/Client.csproj','-c','Release','-p:ProductName='+product,
    '-p:AppIcon='+join(app,'icon.ico'),'-p:BaseIntermediateOutputPath='+join(app,'obj')+'/',
    '-p:BaseOutputPath='+join(app,'bin')+'/', '-p:RestoreIgnoreFailedSources=true',
    ...(env.CLIENT_RUNTIME ? ['-p:RuntimeFrameworkVersion='+env.CLIENT_RUNTIME, '-p:TargetLatestRuntimePatch=false'] : []),
    '-o',join(app,'out')])
  copyFileSync(join(app,'out',product+'.exe'),join(output,product+'-Setup.exe'))
}

function signing() {
  const privateDir = join(dir,'private')
  mkdirSync(privateDir, { recursive:true, mode:0o700 })
  const file = env.CLIENT_KEYSTORE || join(privateDir,'clients.p12')
  const password = join(privateDir,'password')
  if (!env.CLIENT_KEYSTORE && !existsSync(file)) {
    const pass = randomBytes(32).toString('hex')
    writeFileSync(password,pass,{ mode:0o600, flag:'wx' })
    run('keytool',['-genkeypair','-alias','client','-keyalg','RSA','-keysize','3072','-validity','10000',
      '-storetype','PKCS12','-keystore',file,'-storepass:env','CLIENT_PASS','-dname','CN=Local Client Release'],{ env:{...env,CLIENT_PASS:pass} })
  }
  const pass = env.CLIENT_KEYSTORE ? env.CLIENT_PASS : readFileSync(password,'utf8').trim()
  if (!pass) throw Error('Missing CLIENT_PASS')
  return { file,pass }
}

function android(product) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT
  if (!sdk) throw Error('Set ANDROID_HOME')
  const tools = join(sdk,'build-tools',env.ANDROID_BUILD_TOOLS || '35.0.0')
  const lib = join(sdk,'platforms','android-35','android.jar')
  const app = join(work,product+'-android')
  const classes = join(app,'classes')
  mkdirSync(classes,{recursive:true})
  mkdirSync(join(app,'res/drawable'),{recursive:true})
  const manifest = readFileSync('apps/android/AndroidManifest.xml','utf8')
    .replace('ADDRESS_QUERY',product==='RTeam' ? '<queries><package android:name="app.cordis.rharness"/></queries>' : '')
    .replace('ADDRESS_PROVIDER',product==='RHarness' ? '<provider android:name="app.cordis.shell.MainActivity$NodeHint" android:authorities="app.cordis.rharness.node" android:exported="true"/>' : '')
    .replaceAll('PRODUCT_NAME',product).replaceAll('PRODUCT_ID',product.toLowerCase()).replaceAll('BUILD_NUMBER',build)
  writeFileSync(join(app,'AndroidManifest.xml'),manifest)
  const mark = blocks(product).map(([a,b,c,d])=>'M'+a+','+b+'H'+c+'V'+d+'H'+a+'Z').join('')
  writeFileSync(join(app,'res/drawable/icon.xml'),'<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="48dp" android:height="48dp" android:viewportWidth="48" android:viewportHeight="48"><path android:fillColor="#'+color(product)+'" android:pathData="M0,0H48V48H0Z"/><path android:fillColor="#FFFFFF" android:pathData="'+mark+'"/></vector>')
  const exec = (bin,args) => run(bin,args,{cwd:app})
  const aapt = join(tools,cmd('aapt2'))
  exec(aapt,['compile','--dir','res','-o','res.zip'])
  exec(aapt,['link','-o','raw.apk','-I',lib,'--manifest','AndroidManifest.xml','res.zip'])
  exec('javac',['-encoding','UTF-8','--release','8','-classpath',lib,'-d',classes,resolve('apps/android/MainActivity.java'),resolve('apps/android/ClientUpdate.java')])
  exec('jar',['cf','app.jar','-C',classes,'.'])
  exec('java',['-cp',join(tools,'lib/d8.jar'),'com.android.tools.r8.D8','--min-api','26','--lib',lib,'--output',app,'app.jar'])
  exec('jar',['uf','raw.apk','classes.dex'])
  exec(join(tools,cmd('zipalign')),['-p','4','raw.apk','aligned.apk'])
  const { file,pass } = signing()
  const apk = join(output,product+'.apk')
  const signer = join(tools,'lib/apksigner.jar')
  run('java',['-jar',signer,'sign','--ks',resolve(file),'--ks-pass','env:CLIENT_PASS','--v4-signing-enabled','false','--out',apk,'aligned.apk'],{cwd:app,env:{...env,CLIENT_PASS:pass}})
  exec('java',['-jar',signer,'verify','--verbose',apk])
  const meta = execFileSync(join(tools,cmd('aapt')),['dump','badging',apk],{encoding:'utf8',windowsHide:true})
  if (!meta.includes("name='app.cordis."+product.toLowerCase()+"'") || !meta.includes("launchable-activity: name='app.cordis.shell.MainActivity'")) throw Error('Invalid APK metadata')
  if (!meta.includes("versionCode='"+build+"'")) throw Error('Invalid APK version')
  const bytes = readFileSync(apk)
  writeFileSync(join(output,product+'.json'),JSON.stringify({
    packageName: 'app.cordis.'+product.toLowerCase(), versionCode:Number(build),
    size:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')
  })+'\n')
  console.log(meta.split('\n')[0])
}

for (const product of products) {
  if (enabled('android')) android(product)
  if (enabled('windows')) windows(product)
}
