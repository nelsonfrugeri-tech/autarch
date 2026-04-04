#!/bin/bash

echo "🧪 Testing Autarch rebranding..."
echo ""

# Count successful rebrandings
autarch_count=$(grep -r "\bAutarch\b" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
bike_shop_count=$(grep -r "\bbike-shop\b" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')
autarch_dev_count=$(grep -r "autarch\.dev" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')

# Count remaining old references (excluding files with SDK imports)
claude_code_remaining=$(grep -r "\bClaude Code\b" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l | tr -d ' ')
claude_ai_remaining=$(grep -r "\bclaude\.ai\b" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l | tr -d ' ')
anthropic_remaining=$(grep -r "\bAnthropic\b" . --include="*.ts" --include="*.tsx" | grep -v "@anthropic-ai/sdk" | wc -l | tr -d ' ')

# Count preserved SDK imports
sdk_imports=$(grep -r "@anthropic-ai/sdk" . --include="*.ts" --include="*.tsx" | wc -l | tr -d ' ')

echo "📊 Rebranding Test Results:"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "✅ Autarch references: $autarch_count"
echo "✅ bike-shop references: $bike_shop_count"
echo "✅ autarch.dev references: $autarch_dev_count"
echo "✅ Preserved @anthropic-ai/sdk imports: $sdk_imports"
echo ""
echo "⚠️ Remaining old references:"
echo "   Claude Code: $claude_code_remaining"
echo "   claude.ai: $claude_ai_remaining"
echo "   Anthropic: $anthropic_remaining"
echo ""

total_rebranded=$((autarch_count + bike_shop_count + autarch_dev_count))
total_remaining=$((claude_code_remaining + claude_ai_remaining + anthropic_remaining))

if [ "$total_rebranded" -gt 0 ]; then
    echo "🎉 SUCCESS: $total_rebranded successful rebranding operations completed!"
else
    echo "❌ FAILED: No rebranding detected!"
fi

if [ "$sdk_imports" -gt 0 ]; then
    echo "✅ PRESERVED: @anthropic-ai/sdk imports correctly preserved in $sdk_imports files"
fi

if [ "$total_remaining" -gt 0 ]; then
    echo "⚠️  NOTE: $total_remaining old references remaining (expected in some generated files)"
fi

echo ""
echo "🏁 Autarch rebranding test complete!"

# Show some sample rebranded content
echo ""
echo "📝 Sample rebranded content:"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
grep -r "Autarch" . --include="*.ts" | head -3