#!/bin/bash
set -e

echo "🔧 Fixing broken @bike-shop-ai/sdk → @anthropic-ai/sdk imports..."

# Find all files with broken SDK imports and fix them
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "@bike-shop-ai/sdk" "$file"; then
        echo "Fixing SDK import: $file"
        # Use perl for cross-platform compatibility
        perl -pi -e 's/@bike-shop-ai\/sdk/@anthropic-ai\/sdk/g' "$file"
    fi
done

echo "✅ SDK imports fix complete!"
echo ""

# Verify the changes
echo "🔍 Verification:"
remaining=$(find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | xargs grep "@bike-shop-ai" 2>/dev/null | wc -l || echo "0")
echo "Remaining @bike-shop-ai references: $remaining"

if [ "$remaining" -eq 0 ]; then
    echo "✅ All SDK imports successfully fixed to @anthropic-ai/sdk"
else
    echo "⚠️  Some @bike-shop-ai references still remain"
    find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | xargs grep "@bike-shop-ai" 2>/dev/null | head -5
fi