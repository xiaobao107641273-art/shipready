# Seed ShipReady demo data. Run: powershell -ExecutionPolicy Bypass -File seed-demo.ps1
$base = "https://shipready-dev1.atlassian.net"
$email = "aragornroland.agent@proton.me"
$token = Read-Host "Paste your Atlassian API token"
$auth = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${email}:${token}"))
$h = @{ Authorization = $auth; Accept = "application/json"; "Content-Type" = "application/json" }
function Call($method, $path, $body) {
  $params = @{ Method = $method; Uri = $base + $path; Headers = $h }
  if ($body) { $params.Body = ($body | ConvertTo-Json -Depth 10) }
  Invoke-RestMethod @params
}
$me = Call GET "/rest/api/3/myself" $null
$acct = $me.accountId
$projs = (Call GET "/rest/api/3/project/search" $null).values
$proj = $projs | Where-Object { $_.key -eq "SHIP" } | Select-Object -First 1
if (-not $proj) {
  $proj = Call POST "/rest/api/3/project" @{
    key = "SHIP"; name = "ShipReady Demo"; projectTypeKey = "software"
    projectTemplateKey = "com.pyxis.greenhopper.jira:gh-simplified-agility-kanban"
    leadAccountId = $acct }
}
$types = Call GET "/rest/api/3/issuetype/project?projectId=$($proj.id)" $null
$epicType = ($types | Where-Object { $_.name -eq "Epic" }).id
$taskType = ($types | Where-Object { $_.name -eq "Task" }).id
if (-not $taskType) { $taskType = ($types | Where-Object { $_.name -eq "Story" }).id }
function Issue($summary, $type, $parent, $priority, $labels) {
  $f = @{ project = @{ key = "SHIP" }; summary = $summary; issuetype = @{ id = $type } }
  if ($parent) { $f.parent = @{ key = $parent } }
  if ($priority) { $f.priority = @{ name = $priority } }
  if ($labels) { $f.labels = $labels }
  (Call POST "/rest/api/3/issue" @{ fields = $f }).key
}
$epic = Issue "Release 2.4 - Checkout revamp" $epicType $null $null $null
Write-Host "Epic: $epic"
$children = @(
  @("New checkout page layout", $true), @("Payment provider migration", $true),
  @("Cart persistence fix", $true), @("Address autocomplete", $true),
  @("Order confirmation emails", $true), @("Analytics events for funnel", $true),
  @("Accessibility pass on checkout", $true), @("Load test checkout API", $false),
  @("Fraud rules tuning", $false))
foreach ($c in $children) {
  $k = Issue $c[0] $taskType $epic $null $null
  Write-Host "Child: $k $($c[0]) done=$($c[1])"
  if ($c[1]) {
    $tr = (Call GET "/rest/api/3/issue/$k/transitions" $null).transitions |
      Where-Object { $_.to.statusCategory.key -eq "done" } | Select-Object -First 1
    if ($tr) { Call POST "/rest/api/3/issue/$k/transitions" @{ transition = @{ id = $tr.id } } | Out-Null }
  }
}
$blocker = Issue "Payment gateway timeout under load" $taskType $null "Highest" @("blocker")
Write-Host "Blocker: $blocker"
Call POST "/rest/api/3/issueLink" @{
  type = @{ name = "Blocks" }; inwardIssue = @{ key = $epic }; outwardIssue = @{ key = $blocker } } | Out-Null
$spaces = (Call GET "/wiki/rest/api/space?limit=50" $null).results
if (-not ($spaces | Where-Object { $_.key -eq "REL" })) {
  Call POST "/wiki/rest/api/space" @{ key = "REL"; name = "Releases" } | Out-Null
}
$page = Call POST "/wiki/rest/api/content" @{
  type = "page"; title = "Release notes for $epic"; space = @{ key = "REL" }
  body = @{ storage = @{ value = "<p>Release notes for $epic (Release 2.4 - Checkout revamp). Scope, rollout plan and known risks are tracked on the release issue.</p>"; representation = "storage" } } }
Write-Host "Confluence page id: $($page.id)"
Write-Host "DONE epic=$epic blocker=$blocker"
