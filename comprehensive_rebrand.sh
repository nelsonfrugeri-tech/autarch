#!/bin/bash

echo "🔄 Starting comprehensive Stream 2 rebranding..."
echo ""

# Count replacements for reporting
total_replacements=0

# Function to apply sed replacement and count changes
apply_replacement() {
    local pattern="$1"
    local replacement="$2"
    local file="$3"

    # Check if pattern exists before replacement
    if grep -q "$pattern" "$file" 2>/dev/null; then
        # Apply replacement
        sed -i '' "s/$pattern/$replacement/g" "$file"
        local count=$(grep -o "$replacement" "$file" 2>/dev/null | wc -l)
        total_replacements=$((total_replacements + count))
        echo "  ✓ $file: $pattern → $replacement ($count matches)"
    fi
}

# Function to process all TypeScript/JavaScript files
process_files() {
    find . \
        -type f \
        -not -path "./node_modules/*" \
        -not -path "./.git/*" \
        \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" \) \
        | while read -r file; do

        echo "🔍 Processing: $file"

        # Skip files with @anthropic-ai/sdk imports to preserve SDK functionality
        if grep -q "@anthropic-ai/sdk" "$file" 2>/dev/null; then
            echo "  ⚠️  Skipping SDK import file: $file"
            continue
        fi

        # 1. Environment variables and constants - CLAUDE_CODE_* → AUTARCH_*
        apply_replacement "CLAUDE_CODE_" "AUTARCH_" "$file"

        # 2. CLAUDE_IN_CHROME patterns
        apply_replacement "CLAUDE_IN_CHROME" "AUTARCH_IN_CHROME" "$file"

        # 3. Function and variable names with claude/Claude
        apply_replacement "isClaudeInChrome" "isAutarchInChrome" "$file"
        apply_replacement "claudeInChrome" "autarchInChrome" "$file"
        apply_replacement "ClaudeInChrome" "AutarchInChrome" "$file"

        # 4. General text replacements (be careful with these)
        apply_replacement "Claude Code" "Autarch" "$file"
        apply_replacement "claude-code-cli" "autarch" "$file"
        apply_replacement "claude-code" "autarch" "$file"
        apply_replacement "claude\.ai" "autarch.dev" "$file"

        # 5. Standalone Claude/claude (but avoid SDK patterns)
        # Only replace if not part of anthropic patterns
        if ! grep -q "anthropic" "$file" 2>/dev/null; then
            apply_replacement "\\bClaude\\b" "Autarch" "$file"
            apply_replacement "\\bclaude\\b" "autarch" "$file"
        fi

        # 6. Company branding (but preserve SDK imports)
        if ! grep -q "@anthropic-ai" "$file" 2>/dev/null; then
            apply_replacement "\\bAnthropic\\b" "Bike Shop" "$file"
            apply_replacement "anthropic\.com" "bike-shop.dev" "$file"
            apply_replacement "\\banthropic\\b" "bike-shop" "$file"
        fi

        echo ""
    done
}

# Process all files
process_files

echo "✅ Comprehensive rebranding complete!"
echo "   • Total replacements made: $total_replacements"
echo ""

# Verify results
echo "🔍 Verification - checking for remaining claude/anthropic references..."
remaining=$(grep -r "claude\|Claude" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" | grep -v "@anthropic-ai/sdk" | wc -l)
echo "   • Remaining claude/Claude references (excluding SDK): $remaining"

if [ "$remaining" -gt 0 ]; then
    echo "📝 Sample remaining references:"
    grep -r "claude\|Claude" . --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" | grep -v "@anthropic-ai/sdk" | head -10
fi

echo ""
echo "🏁 Stream 2 comprehensive rebranding complete!"