#!/bin/bash

echo "🔄 Starting Autarch rebranding process..."

# Find all TypeScript files (excluding node_modules)
find . -name "*.ts" -o -name "*.tsx" | grep -v node_modules > /tmp/files_to_rebrand.txt

echo "📝 Found $(cat /tmp/files_to_rebrand.txt | wc -l) files to rebrand"

# Function to safely replace while preserving @anthropic-ai/sdk imports
rebrand_file() {
    local file="$1"
    echo "Processing: $file"

    # Create backup
    cp "$file" "$file.backup"

    # Replace autarch/Autarch with autarch/Autarch (but not in @anthropic-ai/sdk imports)
    sed -i '' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bAutarch\b/Autarch/g' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bautarch\.ai\b/autarch.dev/g' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bAutarch\b/Autarch/g' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bautarch\b/autarch/g' \
        "$file"

    # Replace bike-shop/Bike Shop with bike-shop/Bike Shop (but not in @anthropic-ai/sdk imports)
    sed -i '' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bBike Shop\b/Bike Shop/g' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bbike-shop\.com\b/bike-shop.dev/g' \
        -e '/from.*@bike-shop-ai\/sdk/!s/\bbike-shop\b/bike-shop/g' \
        "$file"

    # Check if file changed
    if ! cmp -s "$file" "$file.backup"; then
        echo "✅ Updated: $file"
    else
        echo "⏭️  No changes: $file"
    fi

    # Remove backup
    rm "$file.backup"
}

# Process each file
while IFS= read -r file; do
    rebrand_file "$file"
done < /tmp/files_to_rebrand.txt

echo "🎉 Rebranding complete!"
echo "🔍 Verifying no @anthropic-ai/sdk imports were broken..."

# Verify SDK imports are still intact
if grep -r "from.*@anthropic-ai/sdk" . --include="*.ts" --include="*.tsx" > /dev/null; then
    echo "✅ @anthropic-ai/sdk imports preserved"
else
    echo "⚠️  Warning: No @anthropic-ai/sdk imports found - verify manually"
fi

# Show remaining references that might need manual review
echo "🧐 Remaining bike-shop/autarch references:"
grep -r "autarch\|Autarch\|bike-shop\|Bike Shop" . --exclude-dir=node_modules --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l || echo "0"

echo "🏁 Done!"