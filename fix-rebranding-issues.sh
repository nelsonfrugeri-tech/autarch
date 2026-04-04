#!/bin/bash

echo "🔧 Fixing Stream 2 rebranding issues..."

# Fix broken identifiers (spaces in function names)
echo "Fixing broken function names..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  sed -i 's/getBike ShopApiKey/getBikeShopApiKey/g' "$file"
  sed -i 's/isBike ShopAuth/isBikeShopAuth/g' "$file"
  sed -i 's/preconnectBike ShopApi/preconnectBikeShopApi/g' "$file"
  sed -i 's/isFirstPartyBike ShopBaseUrl/isFirstPartyBikeShopBaseUrl/g' "$file"
  sed -i 's/Bike Shop API/BikeShop API/g' "$file"
done

# Fix SDK imports that were incorrectly rebranded
echo "Restoring @anthropic-ai/sdk imports..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  sed -i 's/@bike-shop-ai\/sdk/@anthropic-ai\/sdk/g' "$file"
  sed -i 's/@bike-shop\/sdk/@anthropic-ai\/sdk/g' "$file"
done

# Fix API headers that were incorrectly rebranded
echo "Restoring API contract headers..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  sed -i 's/bike-shop-version/anthropic-version/g' "$file"
  sed -i 's/bike-shop-beta/anthropic-beta/g' "$file"
done

# Fix API URLs that should remain as anthropic.com
echo "Restoring API URLs..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  sed -i 's/api\.bike-shop\.dev/api.anthropic.com/g' "$file"
  sed -i 's/console\.bike-shop\.dev/console.anthropic.com/g' "$file"
  sed -i 's/bike-shop\.dev\/api/anthropic.com\/api/g' "$file"
done

# Fix remaining CLAUDE_CODE_* environment variables to AUTARCH_*
echo "Completing environment variable migration..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  sed -i 's/CLAUDE_CODE_/AUTARCH_/g' "$file"
  sed -i 's/CLAUDE_BRIDGE_/AUTARCH_BRIDGE_/g' "$file"
  sed -i 's/CLAUDE_PLUGIN_/AUTARCH_PLUGIN_/g' "$file"
done

# Fix any remaining "Bike Shop" in non-branding contexts
echo "Fixing contextual Bike Shop references..."
find . -name "*.ts" -o -name "*.tsx" | while read file; do
  # Fix in imports and function declarations
  sed -i 's/{ Bike ShopBedrock }/{ BikeShopBedrock }/g' "$file"
  sed -i 's/{ Bike ShopVertex }/{ BikeShopVertex }/g' "$file"
  sed -i 's/Bike ShopBedrock/BikeShopBedrock/g' "$file"
  sed -i 's/Bike ShopVertex/BikeShopVertex/g' "$file"
done

echo "✅ Rebranding fixes completed!"
echo ""
echo "🔍 Running verification..."

# Quick verification
if grep -r "getBike Shop" . --include="*.ts" --include="*.tsx" >/dev/null 2>&1; then
  echo "❌ Still found broken function names"
  grep -r "getBike Shop" . --include="*.ts" --include="*.tsx" | head -3
else
  echo "✅ No broken function names found"
fi

if grep -r "@bike-shop-ai/sdk\|@bike-shop/sdk" . --include="*.ts" --include="*.tsx" >/dev/null 2>&1; then
  echo "❌ Still found incorrect SDK imports"
  grep -r "@bike-shop-ai/sdk\|@bike-shop/sdk" . --include="*.ts" --include="*.tsx" | head -3
else
  echo "✅ SDK imports correctly preserved"
fi

echo "🎉 Fix script completed!"