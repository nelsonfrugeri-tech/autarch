#!/bin/bash

# Fix malformed replacements where "BIKE-SHOP" replaced numbers incorrectly
# This script reverts common patterns based on context analysis

echo "🔧 Fixing malformed replacements where BIKE-SHOP replaced numbers..."

# Common patterns to fix (based on typical programming values)
declare -A replacements=(
    ["1BIKE-SHOPBIKE-SHOP"]="100"          # History page size
    ["2BIKE-SHOPBIKE-SHOP"]="200"          # HTTP status OK
    ["15BIKE-SHOPBIKE-SHOPBIKE-SHOP"]="15000"  # Timeout values
    ["1BIKE-SHOP24"]="1024"               # Buffer sizes
    ["BIKE-SHOPO6BIKE-SHOPBIKE-SHOP"]="0o600"    # File permissions (octal)
    ["5BIKE-SHOP"]="500"                  # Timeout values
    ["1BIKE-SHOPBIKE-SHOPBIKE-SHOPBIKE-SHOP"]="10000"    # Large timeout values
)

# Additional single BIKE-SHOP replacements that should be 0
declare -A zero_replacements=(
    ["match[BIKE-SHOP]"]="match[0]"
    ["i >= BIKE-SHOP"]="i >= 0"
    ["id > BIKE-SHOP"]="id > 0"
    ["=== BIKE-SHOP"]="=== 0"
    ["length === BIKE-SHOP"]="length === 0"
    ["pendingEntries.length === BIKE-SHOP"]="pendingEntries.length === 0"
    ["slice(BIKE-SHOP"]="slice(0"
    ["'BIKE-SHOP'"]="'0'"
    ["parseInt(match[2] || 'BIKE-SHOP')"]="parseInt(match[2] || '0')"
)

# Find TypeScript/JavaScript files
files=$(find . -name "*.ts" -o -name "*.js" | grep -v node_modules | grep -v .git)

count=0
for file in $files; do
    if [[ -f "$file" ]]; then
        # Check if file contains malformed patterns
        if grep -q "BIKE-SHOP" "$file"; then
            echo "Processing: $file"

            # Apply multi-character replacements
            for pattern in "${!replacements[@]}"; do
                replacement="${replacements[$pattern]}"
                if grep -q "$pattern" "$file"; then
                    echo "  Replacing: $pattern → $replacement"
                    sed -i.backup "s/$pattern/$replacement/g" "$file"
                    ((count++))
                fi
            done

            # Apply zero replacements
            for pattern in "${!zero_replacements[@]}"; do
                replacement="${zero_replacements[$pattern]}"
                if grep -q -F "$pattern" "$file"; then
                    echo "  Replacing: $pattern → $replacement"
                    # Escape special chars for sed
                    escaped_pattern=$(printf '%s\n' "$pattern" | sed 's/[][\.*^$()+?{|]/\\&/g')
                    escaped_replacement=$(printf '%s\n' "$replacement" | sed 's/[[\.*^$()+?{|]/\\&/g')
                    sed -i.backup "s/$escaped_pattern/$escaped_replacement/g" "$file"
                    ((count++))
                fi
            done
        fi
    fi
done

echo "✅ Fixed $count malformed replacements"

# Clean up backup files
find . -name "*.backup" -delete

echo "🧹 Cleaned up backup files"
echo "✨ Malformed replacement fix complete!"