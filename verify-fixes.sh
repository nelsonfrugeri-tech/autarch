#!/bin/bash

echo "🔍 Verifying Stream 2 fixes..."
echo ""

# Check 1: Broken function names
echo "1. Checking for broken function names..."
BROKEN_FUNCS=$(grep -r "getBike Shop" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
if [ "$BROKEN_FUNCS" -eq "0" ]; then
    echo "✅ No broken function names found"
else
    echo "❌ Found $BROKEN_FUNCS broken function names"
    grep -r "getBike Shop" . --include="*.ts" --include="*.tsx" | head -3
fi

# Check 2: SDK imports
echo ""
echo "2. Checking SDK imports..."
WRONG_SDK=$(grep -r "@bike-shop-ai/sdk\|@bike-shop/sdk" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
if [ "$WRONG_SDK" -eq "0" ]; then
    echo "✅ All SDK imports correct"
else
    echo "⚠️  Found $WRONG_SDK potentially incorrect SDK imports"
    grep -r "@bike-shop.*sdk" . --include="*.ts" --include="*.tsx"
fi

# Check 3: Environment variables
echo ""
echo "3. Checking environment variables..."
CLAUDE_ENVS=$(grep -r "CLAUDE_CODE_" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
if [ "$CLAUDE_ENVS" -eq "0" ]; then
    echo "✅ All CLAUDE_CODE_* variables migrated to AUTARCH_*"
else
    echo "❌ Found $CLAUDE_ENVS unmigrated CLAUDE_CODE_* variables"
    grep -r "CLAUDE_CODE_" . --include="*.ts" --include="*.tsx" | head -3
fi

# Check 4: API contracts
echo ""
echo "4. Checking API contracts..."
WRONG_API=$(grep -r "bike-shop-version\|api\.bike-shop\.dev" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
if [ "$WRONG_API" -eq "0" ]; then
    echo "✅ API contracts preserved correctly"
else
    echo "❌ Found $WRONG_API incorrect API references"
    grep -r "bike-shop-version\|api\.bike-shop\.dev" . --include="*.ts" --include="*.tsx" | head -3
fi

# Check 5: Preserved Anthropic SDK
echo ""
echo "5. Checking preserved @anthropic-ai/sdk imports..."
ANTHROPIC_SDK=$(grep -r "@anthropic-ai/sdk" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
echo "✅ Found $ANTHROPIC_SDK @anthropic-ai/sdk imports (preserved for Phase 2)"

# Check 6: Core directories
echo ""
echo "6. Checking Stream 2 core directories..."
DIRS=(tools commands components screens ink hooks skills plugins keybindings entrypoints cli)
for dir in "${DIRS[@]}"; do
    if [ -d "$dir" ]; then
        COUNT=$(find "$dir" -type f | wc -l | tr -d ' ')
        echo "✅ $dir/ ($COUNT files)"
    else
        echo "❌ Missing $dir/"
    fi
done

echo ""
echo "🎯 Fix verification complete!"