#!/bin/bash

echo "🔧 Fixing unmigrated environment variables..."
echo "Converting CLAUDE_CODE_* → AUTARCH_*"

# Fix all instances of unmigrated environment variables
find . -type f -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | \
grep -v node_modules | \
grep -v .git | \
xargs sed -i '' 's/CLAUDE_CODE_/AUTARCH_/g'

echo "✅ Environment variables fix complete!"

echo ""
echo "🔍 Verification:"
unmigrated_env_count=$(find . -type f -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | \
grep -v node_modules | \
grep -v .git | \
xargs grep -l "CLAUDE_CODE_" | wc -l | tr -d ' ')

echo "Remaining unmigrated env vars: $unmigrated_env_count"
if [ "$unmigrated_env_count" -eq 0 ]; then
    echo "✅ All environment variables fixed!"
else
    echo "❌ $unmigrated_env_count environment variables still need fixing"
fi