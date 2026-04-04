#!/bin/bash

echo "🔄 Starting Autarch rebranding (simple approach)..."

# Find all TypeScript files
find . -name "*.ts" -o -name "*.tsx" | grep -v node_modules > /tmp/ts_files.txt

echo "📝 Found $(cat /tmp/ts_files.txt | wc -l) TypeScript files"

# Step 1: Replace "Claude Code" with "Autarch"
echo "🔄 Replacing 'Claude Code' with 'Autarch'..."
while IFS= read -r file; do
    sed -i '' 's/Claude Code/Autarch/g' "$file"
done < /tmp/ts_files.txt

# Step 2: Replace "claude.ai" with "autarch.dev"
echo "🔄 Replacing 'claude.ai' with 'autarch.dev'..."
while IFS= read -r file; do
    sed -i '' 's/claude\.ai/autarch.dev/g' "$file"
done < /tmp/ts_files.txt

# Step 3: Replace standalone "Claude" with "Autarch" (but not in imports)
echo "🔄 Replacing standalone 'Claude' with 'Autarch'..."
while IFS= read -r file; do
    # Skip files with @anthropic-ai/sdk imports to be safe
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bClaude\b/Autarch/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 4: Replace standalone "claude" with "autarch" (but not in imports)
echo "🔄 Replacing standalone 'claude' with 'autarch'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bclaude\b/autarch/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 5: Replace "Anthropic" with "Bike Shop" (but not in imports)
echo "🔄 Replacing 'Anthropic' with 'Bike Shop'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bAnthropic\b/Bike Shop/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 6: Replace "anthropic.com" with "bike-shop.dev"
echo "🔄 Replacing 'anthropic.com' with 'bike-shop.dev'..."
while IFS= read -r file; do
    sed -i '' 's/anthropic\.com/bike-shop.dev/g' "$file"
done < /tmp/ts_files.txt

# Step 7: Replace standalone "anthropic" with "bike-shop" (but not in imports)
echo "🔄 Replacing standalone 'anthropic' with 'bike-shop'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\banthropic\b/bike-shop/g' "$file"
    fi
done < /tmp/ts_files.txt

echo "🎉 Rebranding complete!"

# Verify results
echo "📊 Summary:"
echo "  Claude Code → Autarch: $(grep -r "Autarch" . --include="*.ts" | wc -l) instances"
echo "  claude.ai → autarch.dev: $(grep -r "autarch\.dev" . --include="*.ts" | wc -l) instances"
echo "  bike-shop references: $(grep -r "bike-shop" . --include="*.ts" | wc -l) instances"

echo "🔍 Remaining claude/anthropic references:"
remaining=$(grep -r "claude\|Claude\|anthropic\|Anthropic" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l)
echo "  $remaining references (excluding @anthropic-ai/sdk imports)"

if [ "$remaining" -gt 0 ]; then
    echo "📝 Sample remaining references:"
    grep -r "claude\|Claude\|anthropic\|Anthropic" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | head -5
fi

echo "🏁 Done!"