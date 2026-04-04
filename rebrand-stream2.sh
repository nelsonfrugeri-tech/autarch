#!/bin/bash

# Rebranding script for Stream 2 - Tools, Commands & CLI
# Systematically rebrand all references from autarch to Autarch

set -e

echo "🔄 Starting Stream 2 rebranding (Tools, Commands & CLI)..."
echo ""

# Count processed files
total_files=0
total_replacements=0

# Function to rebrand text content in files
rebrand_content() {
  local file="$1"

  # Skip binary files and node_modules
  if [[ "$file" == *"node_modules"* ]] || [[ "$file" == *".git"* ]]; then
    return 0
  fi

  # Skip non-text files
  if ! file "$file" | grep -q "text\|JSON"; then
    return 0
  fi

  ((total_files++))

  # Apply rebranding rules in order of specificity (most specific first)
  # This prevents partial replacements

  # 1. Full product names and phrases
  sed -i.bak 's/Autarch/Autarch/g' "$file" 2>/dev/null || true
  sed -i.bak 's/autarch/autarch/g' "$file" 2>/dev/null || true
  sed -i.bak 's/autarch/autarch/g' "$file" 2>/dev/null || true

  # 2. Domain names
  sed -i.bak 's/autarch\.ai/autarch.dev/g' "$file" 2>/dev/null || true
  sed -i.bak 's/bike-shop\.com/bike-shop.dev/g' "$file" 2>/dev/null || true

  # 3. Company names (capitalized)
  sed -i.bak 's/Bike Shop/Bike Shop/g' "$file" 2>/dev/null || true

  # 4. Lowercase product names
  sed -i.bak 's/Autarch/Autarch/g' "$file" 2>/dev/null || true
  sed -i.bak 's/autarch/autarch/g' "$file" 2>/dev/null || true

  # 5. Lowercase company names
  sed -i.bak 's/bike-shop/bike-shop/g' "$file" 2>/dev/null || true

  rm -f "$file.bak"

  if [ $((total_files % 100)) -eq 0 ]; then
    echo "  ✓ Processed $total_files files..."
  fi
}

# Process all files in Stream 2 directories
echo "📁 Processing Stream 2 directories..."
echo ""

# Find and process all text files
while IFS= read -r -d '' file; do
  rebrand_content "$file"
done < <(find . \
  -type f \
  -not -path "./node_modules/*" \
  -not -path "./.git/*" \
  -not -path "./.autarch/*" \
  -not -path "./.vscode/*" \
  -not -path "./dist/*" \
  -not -path "./build/*" \
  -not -name "package-lock.json" \
  \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" -o -name "*.json" \
     -o -name "*.md" -o -name "*.txt" -o -name "*.yml" -o -name "*.yaml" -o -name "*.sh" \) \
  -print0)

echo ""
echo "✅ Rebranding complete!"
echo "   • Files processed: $total_files"
echo ""
echo "Stream 2 directories and files have been successfully rebranded."
echo "Next step: Verify zero vazamento with verify-rebranding.sh"
