#!/bin/bash

echo "🔄 Starting Autarch rebranding (simple approach)..."

# Find all TypeScript files
find . -name "*.ts" -o -name "*.tsx" | grep -v node_modules > /tmp/ts_files.txt

echo "📝 Found $(cat /tmp/ts_files.txt | wc -l) TypeScript files"

# Step 1: Replace "Autarch" with "Autarch"
echo "🔄 Replacing 'Autarch' with 'Autarch'..."
while IFS= read -r file; do
    sed -i '' 's/Autarch/Autarch/g' "$file"
done < /tmp/ts_files.txt

# Step 2: Replace "autarch.dev" with "autarch.dev"
echo "🔄 Replacing 'autarch.dev' with 'autarch.dev'..."
while IFS= read -r file; do
    sed -i '' 's/autarch\.ai/autarch.dev/g' "$file"
done < /tmp/ts_files.txt

# Step 3: Replace standalone "Autarch" with "Autarch" (but not in imports)
echo "🔄 Replacing standalone 'Autarch' with 'Autarch'..."
while IFS= read -r file; do
    # Skip files with @anthropic-ai/sdk imports to be safe
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bAutarch\b/Autarch/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 4: Replace standalone "autarch" with "autarch" (but not in imports)
echo "🔄 Replacing standalone 'autarch' with 'autarch'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bautarch\b/autarch/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 5: Replace "Bike Shop" with "Bike Shop" (but not in imports)
echo "🔄 Replacing 'Bike Shop' with 'Bike Shop'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bBike Shop\b/Bike Shop/g' "$file"
    fi
done < /tmp/ts_files.txt

# Step 6: Replace "bike-shop.dev" with "bike-shop.dev"
echo "🔄 Replacing 'bike-shop.dev' with 'bike-shop.dev'..."
while IFS= read -r file; do
    sed -i '' 's/bike-shop\.com/bike-shop.dev/g' "$file"
done < /tmp/ts_files.txt

# Step 7: Replace standalone "bike-shop" with "bike-shop" (but not in imports)
echo "🔄 Replacing standalone 'bike-shop' with 'bike-shop'..."
while IFS= read -r file; do
    if ! grep -q "@anthropic-ai/sdk" "$file"; then
        sed -i '' 's/\bbike-shop\b/bike-shop/g' "$file"
    fi
done < /tmp/ts_files.txt

echo "🎉 Rebranding complete!"

# Verify results
echo "📊 Summary:"
echo "  Autarch → Autarch: $(grep -r "Autarch" . --include="*.ts" | wc -l) instances"
echo "  autarch.dev → autarch.dev: $(grep -r "autarch\.dev" . --include="*.ts" | wc -l) instances"
echo "  bike-shop references: $(grep -r "bike-shop" . --include="*.ts" | wc -l) instances"

echo "🔍 Remaining autarch/bike-shop references:"
remaining=$(grep -r "autarch\|Autarch\|bike-shop\|Bike Shop" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l)
echo "  $remaining references (excluding @anthropic-ai/sdk imports)"

if [ "$remaining" -gt 0 ]; then
    echo "📝 Sample remaining references:"
    grep -r "autarch\|Autarch\|bike-shop\|Bike Shop" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | head -5
fi

echo "🏁 Done!"