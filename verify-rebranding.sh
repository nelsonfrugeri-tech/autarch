#!/bin/bash

# Verification script for Stream 2 rebranding
# Ensures zero vazamento of Claude/Anthropic references

echo "🔍 Verifying Stream 2 rebranding..."
echo ""

# Variables
files_checked=0
warnings=0
errors=0

# Patterns that SHOULD NOT appear in the code (except @anthropic-ai/sdk)
declare -a FORBIDDEN_PATTERNS=(
  "claude-code-cli"
  "claude-code"
  "Claude Code"
  "anthropic\.com"
  "claude\.ai"
)

# Patterns that SHOULD appear in the code
declare -a REQUIRED_PATTERNS=(
  "autarch"
  "Autarch"
  "bike-shop"
  "Bike Shop"
  "@anthropic-ai/sdk"
)

echo "📊 Checking for forbidden Claude/Anthropic references..."
echo ""

# Check for forbidden patterns
for pattern in "${FORBIDDEN_PATTERNS[@]}"; do
  count=$(grep -r "$pattern" . \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" \
    --exclude-dir=node_modules --exclude-dir=.git \
    2>/dev/null | wc -l)

  if [ $count -gt 0 ]; then
    echo "❌ Found $count occurrences of forbidden pattern: '$pattern'"
    ((errors++))
  fi
done

echo ""
echo "📊 Checking for required Autarch/Bike Shop references..."
echo ""

# Check for required patterns
for pattern in "${REQUIRED_PATTERNS[@]}"; do
  count=$(grep -r "$pattern" . \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" --include="*.json" \
    --exclude-dir=node_modules --exclude-dir=.git \
    2>/dev/null | wc -l)

  if [ $count -gt 0 ]; then
    echo "✅ Found $count occurrences of required pattern: '$pattern'"
  else
    echo "⚠️  WARNING: No occurrences found of required pattern: '$pattern'"
    ((warnings++))
  fi
done

echo ""
echo "📋 Verification Summary"
echo "─────────────────────────"
if [ $errors -eq 0 ]; then
  echo "✅ No forbidden Claude/Anthropic references found"
else
  echo "❌ Found $errors forbidden references"
fi

if [ $warnings -eq 0 ]; then
  echo "✅ All required Autarch/Bike Shop references found"
else
  echo "⚠️  $warnings warnings about missing required patterns"
fi

echo ""
if [ $errors -eq 0 ] && [ $warnings -eq 0 ]; then
  echo "🎉 Stream 2 rebranding verification PASSED!"
  exit 0
else
  echo "⚠️  Stream 2 rebranding needs attention"
  exit 1
fi
