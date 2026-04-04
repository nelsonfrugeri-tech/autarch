#!/bin/bash
set -e

echo "🔍 Verifying Stream 2 critical fixes..."
echo "======================================"

# Check 1: Broken identifiers with spaces (critical syntax errors)
echo "1. Checking for broken identifiers with spaces..."
broken_ids=$(grep -r "getBike ShopApiKey\|isFirstPartyBike ShopBaseUrl\|const.*Bike Shop\|import.*Bike Shop" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
if [ "$broken_ids" -eq 0 ]; then
    echo "   ✅ No broken identifiers with spaces found"
else
    echo "   ❌ $broken_ids broken identifiers still exist:"
    grep -r "getBike ShopApiKey\|isFirstPartyBike ShopBaseUrl\|const.*Bike Shop\|import.*Bike Shop" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | head -3
fi

# Check 2: SDK imports (@bike-shop-ai/sdk should be @anthropic-ai/sdk)
echo "2. Checking for broken SDK imports..."
broken_sdk=$(grep -r "from.*@bike-shop-ai/sdk" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
if [ "$broken_sdk" -eq 0 ]; then
    echo "   ✅ No broken @bike-shop-ai/sdk imports found"
else
    echo "   ❌ $broken_sdk broken SDK imports still exist:"
    grep -r "from.*@bike-shop-ai/sdk" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | head -3
fi

# Check 3: Environment variables (CLAUDE_CODE_* should be AUTARCH_*)
echo "3. Checking for unmigrated environment variables..."
unmigrated_env=$(grep -r "process\.env\.CLAUDE_CODE_" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
if [ "$unmigrated_env" -eq 0 ]; then
    echo "   ✅ No unmigrated CLAUDE_CODE_ environment variables found"
else
    echo "   ❌ $unmigrated_env unmigrated environment variables still exist:"
    grep -r "process\.env\.CLAUDE_CODE_" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | head -3
fi

# Check 4: Verify @anthropic-ai/sdk imports are preserved
echo "4. Checking for preserved @anthropic-ai/sdk imports..."
preserved_sdk=$(grep -r "from.*@anthropic-ai/sdk" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
echo "   ✅ Found $preserved_sdk preserved @anthropic-ai/sdk imports"

# Check 5: Verify AUTARCH_ environment variables
echo "5. Checking for migrated AUTARCH_ environment variables..."
migrated_env=$(grep -r "process\.env\.AUTARCH_" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
echo "   ✅ Found $migrated_env properly migrated AUTARCH_ environment variables"

echo ""
echo "======================================"

# Summary
total_issues=$((broken_ids + broken_sdk + unmigrated_env))
if [ "$total_issues" -eq 0 ]; then
    echo "🎉 SUCCESS: All critical Stream 2 issues have been fixed!"
    echo ""
    echo "Summary:"
    echo "- ✅ Broken identifiers: 0"
    echo "- ✅ Broken SDK imports: 0"
    echo "- ✅ Unmigrated env vars: 0"
    echo "- ✅ Preserved SDK imports: $preserved_sdk"
    echo "- ✅ Migrated env vars: $migrated_env"
    echo ""
    echo "Stream 2 is ready for code review!"
else
    echo "⚠️  WARNING: $total_issues critical issues still need to be fixed"
fi

echo "======================================"