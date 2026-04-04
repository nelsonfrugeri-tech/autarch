#!/bin/bash
set -e

echo "🔧 Fixing all remaining broken identifiers with spaces..."

# Fix common broken identifiers patterns
echo "Fixing imports and variable names..."

# Fix import type { Bike Shop }
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "import type { Bike Shop }" "$file"; then
        echo "Fixing import in: $file"
        perl -pi -e 's/import type \{ Bike Shop \}/import type { Anthropic }/g' "$file"
    fi
done

# Fix const { isBike ShopAuthEnabled }
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "isBike ShopAuthEnabled" "$file"; then
        echo "Fixing identifier in: $file"
        perl -pi -e 's/isBike ShopAuthEnabled/isBikeShopAuthEnabled/g' "$file"
    fi
done

# Fix any remaining { Bike Shop } patterns in destructuring
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "{ Bike Shop " "$file"; then
        echo "Fixing destructuring in: $file"
        perl -pi -e 's/\{ Bike Shop /{ Anthropic /g' "$file"
    fi
done

# Fix variable declarations like const Bike Shop =
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "const Bike Shop " "$file"; then
        echo "Fixing const declaration in: $file"
        perl -pi -e 's/const Bike Shop /const anthropic /g' "$file"
    fi
done

# Fix variable usage like Bike Shop.something
find . -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" | while read file; do
    if grep -q "Bike Shop\." "$file"; then
        echo "Fixing variable usage in: $file"
        perl -pi -e 's/Bike Shop\./anthropic./g' "$file"
    fi
done

echo "✅ Broken identifiers fix complete!"
echo ""

# Verify
echo "🔍 Verification:"
remaining=$(grep -r "import type { Bike Shop }\|const Bike Shop \|\{ Bike Shop \|Bike Shop\.\|isBike ShopAuth" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | wc -l || echo "0")
echo "Remaining broken identifiers: $remaining"

if [ "$remaining" -eq 0 ]; then
    echo "✅ All broken identifiers fixed!"
else
    echo "⚠️  Some broken identifiers still remain:"
    grep -r "import type { Bike Shop }\|const Bike Shop \|\{ Bike Shop \|Bike Shop\.\|isBike ShopAuth" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null | head -5
fi