# Saves the backlink engine's account identity (email + password) and, optionally,
# the Gmail App Password for verification emails, on the VPS.
#
# You type the passwords here (hidden). They go over SSH on stdin straight into
# the engine pod, where they are sealed with BACKLINK_CREDENTIAL_KEY. They are
# never put on a command line, in a file, in shell history or in a log, and the
# engine key never leaves the server.
#
#   powershell -ExecutionPolicy Bypass -File scripts\set-account.ps1
param(
  [string]$Email = "tenderhub.lk@gmail.com",
  [string]$Vps = "root@51.79.164.56",
  [string]$Key = "$env:USERPROFILE\.ssh\tenderhub_vps"
)
$ErrorActionPreference = "Stop"

function Read-Secret([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

Write-Host "Account email: $Email"
$password = Read-Secret "Account password for $Email (hidden)"
if (-not $password) { throw "No password entered." }
$payload = @{ identity = @{ username = $Email; password = $password } }

# Public business details that listing forms ask for (shown on listings).
# Only what you type is used; nothing is made up. Press Enter to skip one.
Write-Host "Business details for listing forms (press Enter to skip a field):"
$extra = [ordered]@{}
foreach ($f in @(
  @{ k = "full_name"; p = "Contact name (e.g. TenderHub Team)" },
  @{ k = "company";   p = "Company name (e.g. TenderHub.lk)" },
  @{ k = "phone";     p = "Phone, without +94 (e.g. 77 712 0156)" },
  @{ k = "district";  p = "District (e.g. Colombo)" },
  @{ k = "city";      p = "City" },
  @{ k = "address";   p = "Street address" }
)) {
  $v = (Read-Host -Prompt $f.p).Trim()
  if ($v) { $extra[$f.k] = $v }
}
if ($extra.Count) { $payload.identity.extra = $extra }

$app = Read-Secret "Gmail App Password (16 letters; press Enter to skip)"
if ($app) { $payload.mailbox = @{ email = $Email; app_password = $app } }

$data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))

# This program is sent on stdin to `node -` inside the pod. It calls the engine's
# own API with the key from the pod environment and prints only masked results.
$program = @"
const p=JSON.parse(Buffer.from('$data','base64').toString());
const H={'x-marketing-key':process.env.MARKETING_API_KEY,'x-marketing-actor':'admin-script','content-type':'application/json'};
const call=async(m,u,b)=>{const r=await fetch('http://127.0.0.1:4000/api/v1/backlinks'+u,{method:m,headers:H,body:JSON.stringify(b)});
const j=await r.json().catch(()=>({}));return r.ok&&j.success!==false?{ok:true,data:j.data}:{ok:false,error:j.error||('HTTP '+r.status)};};
(async()=>{
const a=await call('PUT','/identity',p.identity);
console.log('Account identity: '+(a.ok?'saved for '+a.data.username:'FAILED - '+a.error));
if(p.mailbox){const m=await call('PUT','/mailboxes',p.mailbox);
console.log('Gmail: '+(m.ok?(m.data.ok?'connected ('+m.data.email+')':'saved but sign-in failed - '+m.data.error):'FAILED - '+m.error));}
})();
"@
$remote = 'P=$(kubectl -n tenderhub-backlinks get pod -o name | head -1); kubectl -n tenderhub-backlinks exec -i $P -- node -'

$OutputEncoding = New-Object Text.UTF8Encoding $false
try {
  $program | & ssh -i $Key -o BatchMode=yes -o IdentitiesOnly=yes $Vps $remote
} finally {
  $password = $null; $app = $null; $payload = $null; $data = $null; $program = $null
}
