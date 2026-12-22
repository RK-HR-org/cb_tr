[CmdletBinding()]
param(
  [switch]$Execute,
  [string]$ConfirmPhrase = '',
  [switch]$AllowExistingTarget,
  [string]$DumpFile = ''
)

$ErrorActionPreference = 'Stop'
$requiredConfirmation = 'MIGRATE_SUPABASE_TO_TIMEWEB'

function Require-EnvironmentVariable([string]$Name) {
  $value = [Environment]::GetEnvironmentVariable($Name)
  if ([string]::IsNullOrWhiteSpace($value)) {
    throw "Required environment variable is missing: $Name"
  }
  return $value
}

if (-not $Execute) {
  Write-Output 'Dry run only. No database connection was opened and no data was changed.'
  Write-Output 'To execute, provide the documented connection variables and -Execute -ConfirmPhrase MIGRATE_SUPABASE_TO_TIMEWEB.'
  exit 0
}

if ($ConfirmPhrase -cne $requiredConfirmation) {
  throw 'Execution requires the exact confirmation phrase MIGRATE_SUPABASE_TO_TIMEWEB.'
}

$source = Require-EnvironmentVariable 'SUPABASE_DATABASE_URL'
$target = Require-EnvironmentVariable 'TIMEWEB_DATABASE_URL'

if ($source -eq $target) {
  throw 'Source and target connection strings must be different.'
}

$pgDump = Get-Command pg_dump -ErrorAction Stop
$psql = Get-Command psql -ErrorAction Stop
$temporaryDirectory = $null
if ($DumpFile) {
  $dumpPath = [IO.Path]::GetFullPath($DumpFile)
} else {
  $temporaryDirectory = Join-Path ([IO.Path]::GetTempPath()) ("planner-supabase-migration-{0}" -f ([Guid]::NewGuid().ToString('N')))
  $dumpPath = Join-Path $temporaryDirectory 'planner-data.sql'
  New-Item -ItemType Directory -Path $temporaryDirectory -Force | Out-Null
}

try {
  Write-Output 'Validating that the target database is planner_test and is suitable for an import.'
  $identity = & $psql.Source --dbname=$target --tuples-only --no-align --quiet --command "SELECT current_database() || '|' || current_user;"
  if ($LASTEXITCODE -ne 0 -or $identity.Trim() -notmatch '^planner_test\|') {
    throw 'Target identity check failed. The target must be planner_test; no import was started.'
  }

  if (-not $AllowExistingTarget) {
    & $psql.Source --dbname=$target --tuples-only --no-align --quiet --command @'
DO $$
DECLARE
  table_record record;
  has_rows boolean;
BEGIN
  FOR table_record IN
    SELECT n.nspname AS schema_name, c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'auth')
      AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', table_record.schema_name, table_record.table_name)
      INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'TARGET_NOT_EMPTY';
    END IF;
  END LOOP;
END $$;
'@
    if ($LASTEXITCODE -ne 0) { throw 'Target data check failed or target is not empty; no import was started.' }
  }
  if ($AllowExistingTarget) {
    Write-Warning 'AllowExistingTarget was supplied. This script never truncates or deletes target rows; duplicate keys may abort the transaction.'
  }

  Write-Output 'Exporting public and auth data from Supabase without changing the source.'
  $dumpArguments = @(
    '--dbname=' + $source,
    '--data-only',
    '--no-owner',
    '--no-privileges',
    '--schema=public',
    '--schema=auth',
    '--format=plain',
    '--file=' + $dumpPath
  )
  & $pgDump.Source @dumpArguments
  if ($LASTEXITCODE -ne 0) { throw 'Supabase export failed; target import was not started.' }

  Write-Output 'Importing the dump into Timeweb in one transaction.'
  & $psql.Source --dbname=$target --single-transaction --set=ON_ERROR_STOP=1 --file=$dumpPath
  if ($LASTEXITCODE -ne 0) { throw 'Timeweb import failed; psql was instructed to roll back the transaction.' }

  Write-Output 'Import completed. Password hashes and primary-key values were copied as database data; no passwords were printed.'
}
finally {
  if (-not $DumpFile -and (Test-Path -LiteralPath $temporaryDirectory)) {
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }
}
