$ErrorActionPreference='Stop'
$engine=Resolve-Path "$PSScriptRoot/../../marketing-engine"
Push-Location $engine
try {
  npm.cmd run build
  if ($LASTEXITCODE) { throw 'Build failed' }
  $files=@('package.json','dist/index.js','dist/db/database.js','dist/routes/api.js',
    'dist/controllers/backlinks-controller.js','dist/services/dashboard-session.js',
    'node_modules/parse5','node_modules/entities','node_modules/robots-parser',
    'node_modules/ipaddr.js','node_modules/proxy-addr/node_modules/ipaddr.js')
  $files+=@('autonomous','autonomy-stop','common','content','discovery','export','form-inspect','identification',
    'growth','intelligence','link-evidence','locks','monitor','overview','public-web','publishers',
    'qualification','registry','schedule','schema','sources','summary','worker') |
    ForEach-Object { "dist/services/backlinks/$_.js" }
  $files+=Get-ChildItem -File public/backlinks-admin* | ForEach-Object { 'public/'+$_.Name }
  if (!$env:BACKLINK_RELEASE_ARCHIVE) { throw 'Set BACKLINK_RELEASE_ARCHIVE to a new absolute path outside the repository' }
  tar.exe -czf $env:BACKLINK_RELEASE_ARCHIVE @files
  if ($LASTEXITCODE) { throw 'Archive creation failed' }
  Get-FileHash $env:BACKLINK_RELEASE_ARCHIVE
} finally { Pop-Location }
