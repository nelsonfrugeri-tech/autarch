#!/bin/bash

echo "🔧 Fixing ALL broken identifiers with comprehensive approach..."

# Replace all variations of broken identifiers
find . -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" \) ! -path "./node_modules/*" ! -path "./.git/*" -exec sed -i '' \
-e 's/getBike ShopApiKey/getBikeShopApiKey/g' \
-e 's/getBike ShopApiKeyWithSource/getBikeShopApiKeyWithSource/g' \
-e 's/isFirstPartyBike ShopBaseUrl/isFirstPartyBikeShopBaseUrl/g' \
-e 's/hasBike ShopApiKeyAuth/hasBikeShopApiKeyAuth/g' \
-e 's/Bike ShopBedrock/BikeShopBedrock/g' \
-e 's/Bike ShopVertex/BikeShopVertex/g' \
-e 's/isBike ShopControlled/isBikeShopControlled/g' \
-e 's/import type Bike Shop/import type BikeShop/g' \
-e 's/{ Bike Shop }/{ BikeShop }/g' \
-e 's/const bike-shop/const bikeshop/g' \
-e 's/import bike-shop/import bikeshop/g' \
-e 's/Bike Shop Console/Anthropic Console/g' \
-e 's/Bike Shop SDKs/Anthropic SDKs/g' \
-e 's/Bike Shop account/Anthropic account/g' \
-e 's/Bike Shop-controlled/Anthropic-controlled/g' \
-e 's/preconnectBike ShopApi/preconnectBikeShopApi/g' \
{} +

echo "✅ All identifiers fix complete!"

echo ""
echo "🔍 Final verification:"
broken_count=$(grep -r "Bike Shop[A-Za-z]" --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" . | grep -v node_modules | grep -v ".git" | wc -l | tr -d ' ')
echo "Remaining broken identifiers: $broken_count"

if [ "$broken_count" -eq 0 ]; then
    echo "✅ All broken identifiers fixed!"
else
    echo "❌ $broken_count identifiers still need fixing"
    echo "Examples:"
    grep -r "Bike Shop[A-Za-z]" --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" . | grep -v node_modules | head -5
fi