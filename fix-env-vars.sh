#!/bin/bash
set -e

echo "🔧 Fixing CLAUDE_CODE_* → AUTARCH_* environment variables..."

# Find all TypeScript/JavaScript files and replace CLAUDE_CODE_ with AUTARCH_
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "CLAUDE_CODE_" "$file"; then
        echo "Fixing: $file"
        # Use perl for cross-platform compatibility
        perl -pi -e 's/CLAUDE_CODE_/AUTARCH_/g' "$file"
    fi
done

echo "✅ Environment variables migration complete!"
echo ""

# Verify the changes
echo "🔍 Verification:"
remaining=$(find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | xargs grep "CLAUDE_CODE_" 2>/dev/null | wc -l || echo "0")
echo "Remaining CLAUDE_CODE_ references: $remaining"

if [ "$remaining" -eq 0 ]; then
    echo "✅ All CLAUDE_CODE_ environment variables successfully migrated to AUTARCH_"
else
    echo "⚠️  Some CLAUDE_CODE_ references still remain"
    find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | xargs grep "CLAUDE_CODE_" 2>/dev/null | head -5
fi