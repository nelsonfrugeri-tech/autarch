#!/bin/bash

echo "🔧 Fixing broken SDK imports..."
echo "Restoring @bike-shop-ai/sdk → @anthropic-ai/sdk"

# Fix all instances of broken SDK imports
find . -type f -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | \
grep -v node_modules | \
grep -v .git | \
xargs sed -i '' 's/@bike-shop-ai\/sdk/@anthropic-ai\/sdk/g'

echo "✅ SDK imports fix complete!"

echo ""
echo "🔍 Verification:"
broken_sdk_count=$(find . -type f -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | \
grep -v node_modules | \
grep -v .git | \
xargs grep -l "@bike-shop-ai/sdk" | wc -l | tr -d ' ')

echo "Remaining broken SDK imports: $broken_sdk_count"
if [ "$broken_sdk_count" -eq 0 ]; then
    echo "✅ All SDK imports fixed!"
else
    echo "❌ $broken_sdk_count SDK imports still need fixing"
fi