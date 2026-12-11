$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Administrator\Doubao\chats\2026-12-10\new-chat-1\Project-X\src'

function Swap-Lines([string]$rel, [hashtable]$map) {
  $p = Join-Path $root $rel
  $lines = Get-Content -LiteralPath $p
  foreach ($ln in $map.Keys) {
    $idx = $ln - 1
    if ($idx -lt 0 -or $idx -ge $lines.Count) { throw "line out of range $rel $ln" }
    $before = $lines[$idx]
    if ($before -notmatch 'PERMISSIONS\.GRADE_WRITE') { throw "no GRADE_WRITE at $rel : $ln -> $before" }
    $lines[$idx] = $before -replace 'PERMISSIONS\.GRADE_WRITE', "PERMISSIONS.$($map[$ln])"
    Write-Host "$rel : $ln  $($before.Trim())  =>  $($lines[$idx].Trim())"
  }
  Set-Content -LiteralPath $p -Value $lines -Encoding utf8NoBOM
}

Swap-Lines 'apps\answer-card\server\index.ts' @{
  1400='CARD_WRITE'; 1501='CARD_WRITE'; 1570='CARD_WRITE'; 2233='CARD_WRITE';
  2381='CARD_WRITE'; 2403='CARD_WRITE'; 2424='CARD_WRITE'; 2499='CARD_WRITE';
  2873='SCORE_EDIT';
  3126='EXAM_WRITE'; 3186='EXAM_WRITE'; 3295='EXAM_WRITE'; 3406='EXAM_WRITE'; 3507='EXAM_WRITE'
}

Swap-Lines 'apps\answer-card\server\routes\paper-routes.ts' @{ 177='CARD_WRITE'; 413='CARD_WRITE'; 446='CARD_WRITE'; 712='CARD_WRITE'; 757='CARD_WRITE' }

Swap-Lines 'server\routes\review.ts' @{ 132='REVIEW_GRADE' }
Swap-Lines 'server\routes\review-pool.ts' @{ 83='REVIEW_GRADE'; 108='REVIEW_GRADE'; 132='REVIEW_GRADE' }
Swap-Lines 'server\routes\review-session.ts' @{ 38='REVIEW_GRADE'; 61='REVIEW_GRADE' }
Swap-Lines 'server\routes\review-annotations.ts' @{ 71='REVIEW_GRADE'; 120='REVIEW_GRADE' }
Swap-Lines 'server\routes\review-arbitration.ts' @{ 66='REVIEW_RECHECK' }
Swap-Lines 'server\routes\review-assign.ts' @{ 179='REVIEW_ASSIGN'; 253='REVIEW_ASSIGN' }
Swap-Lines 'server\routes\block-grading-config.ts' @{ 74='REVIEW_ASSIGN'; 120='REVIEW_ASSIGN' }
Swap-Lines 'server\routes\score-editing.ts' @{ 283='SCORE_EDIT'; 293='SCORE_EDIT'; 320='SCORE_EDIT'; 488='SCORE_EDIT' }
Swap-Lines 'server\middleware\scanner-scope.ts' @{ 64='CARD_WRITE' }
Swap-Lines 'server\middleware\scanner-auth.ts' @{ 10='CARD_WRITE' }
Swap-Lines 'server\routes\scan-correction.ts' @{ 34='CARD_WRITE' }
Swap-Lines 'server\routes\scanner-pending.ts' @{ 25='CARD_WRITE' }

Write-Host '--- done ---'
