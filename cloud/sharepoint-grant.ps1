# One-time setup so Smart To Do Cloud can write to the project sites, and nothing else.
#
#   1. Gives the "Smart To Do" app registration the Graph application permission
#      Sites.Selected (with admin consent). On its own that permission reaches NO site.
#   2. Grants that app "write" on each project site listed below.
#
# Run it in Windows PowerShell as yourself (a Global or SharePoint admin). It asks you to
# sign in once in the browser. Re-running is safe: existing grants are skipped.
#
#   powershell -ExecutionPolicy Bypass -File .\sharepoint-grant.ps1

$TenantId = "16cb84d0-6951-4257-b7aa-80657cdaebb5"
$AppId    = "cce7b33a-e049-4ee1-9859-a8d6a6b38a0e"   # Smart To Do
$Host_    = "mjpropertyinvestmentsllc.sharepoint.com"
# Active projects. Add or remove paths as projects start and finish.
$Sites = @("/sites/627", "/sites/1811", "/sites/2203", "/sites/2406Curtis", "/sites/2420", "/sites/2306", "/2412")

$ErrorActionPreference = "Stop"
if (-not (Get-Module -ListAvailable Microsoft.Graph.Authentication)) {
  Write-Host "Installing the Microsoft Graph PowerShell module (once)..."
  Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force
}
Import-Module Microsoft.Graph.Authentication
Connect-MgGraph -TenantId $TenantId -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All","Sites.FullControl.All" -NoWelcome

# --- 1. Sites.Selected on the app, with admin consent --------------------------------
$graphSp = (Invoke-MgGraphRequest GET "v1.0/servicePrincipals?`$filter=appId eq '00000003-0000-0000-c000-000000000000'").value[0]
$role    = $graphSp.appRoles | Where-Object { $_.value -eq "Sites.Selected" -and $_.allowedMemberTypes -contains "Application" }
$appSp   = (Invoke-MgGraphRequest GET "v1.0/servicePrincipals?`$filter=appId eq '$AppId'").value[0]
if (-not $appSp) { throw "No service principal for app $AppId in this tenant." }

$have = (Invoke-MgGraphRequest GET "v1.0/servicePrincipals/$($appSp.id)/appRoleAssignments").value |
  Where-Object { $_.appRoleId -eq $role.id }
if ($have) { Write-Host "Sites.Selected: already granted" }
else {
  Invoke-MgGraphRequest POST "v1.0/servicePrincipals/$($appSp.id)/appRoleAssignments" -Body (@{
    principalId = $appSp.id; resourceId = $graphSp.id; appRoleId = $role.id } | ConvertTo-Json) | Out-Null
  Write-Host "Sites.Selected: granted (admin consent)"
}

# --- 2. write on each project site ------------------------------------------------------
$done = @{}
foreach ($path in $Sites) {
  try {
    $site = Invoke-MgGraphRequest GET "v1.0/sites/${Host_}:$path"
  } catch { Write-Warning "$path : site not found, skipped"; continue }
  # Site ids are "host,collectionId,webId". A subsite (e.g. /2412 under the root site) can't
  # hold its own app grant; only its site collection can, and that covers every site in it.
  $parts = $site.id -split ","
  $coll  = Invoke-MgGraphRequest GET "v1.0/sites/$($parts[0]),$($parts[1])"
  if ($coll.id -ne $site.id) {
    $where = if ($coll.webUrl) { $coll.webUrl } else { $coll.id }
    Write-Host ""
    Write-Host "$path is a subsite of $where."
    Write-Host "SharePoint only allows the grant on that whole site collection, so Smart To Do could"
    Write-Host "write to every site and list inside it, not just $path."
    $ans = Read-Host "Grant write on $where ? (y/N)"
    if ($ans -notmatch '^(y|yes)$') { Write-Host "$path : skipped"; continue }
    $site = $coll
  }
  if ($done[$site.id]) { Write-Host "$path : covered above"; continue }
  $done[$site.id] = $true
  try { $perms = (Invoke-MgGraphRequest GET "v1.0/sites/$($site.id)/permissions").value }
  catch { Write-Warning "$path : couldn't read permissions, skipped ($($_.Exception.Message))"; continue }
  $mine  = $perms | Where-Object { $_.grantedToIdentitiesV2.application.id -contains $AppId -or $_.grantedToIdentities.application.id -contains $AppId }
  if ($mine) { Write-Host "$path : already has $($mine.roles -join ',')"; continue }
  Invoke-MgGraphRequest POST "v1.0/sites/$($site.id)/permissions" -Body (@{
    roles = @("write")
    grantedToIdentities = @(@{ application = @{ id = $AppId; displayName = "Smart To Do" } })
  } | ConvertTo-Json -Depth 5) | Out-Null
  Write-Host "$path : write granted"
}

Disconnect-MgGraph | Out-Null
Write-Host ""
Write-Host "Done. Next: give the worker the app's client secret (cloud folder):"
Write-Host "  npx wrangler secret put CLIENT_SECRET"
