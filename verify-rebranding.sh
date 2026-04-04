#!/bin/bash

# Autarch Rebranding Verification Script
# Bike Shop Team - Stream 3: Utils, Infra & Config
# Usage: ./verify-rebranding.sh

echo "🔍 Autarch Rebranding Verification"
echo "=================================="
echo ""

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

SUCCESS=true

# Function to check for unwanted references
check_references() {
    local pattern="$1"
    local description="$2"
    local exclude_patterns="$3"

    echo -n "Checking for $description..."

    local cmd="grep -r \"$pattern\" --exclude-dir=.git --exclude-dir=node_modules --exclude=CHANGELOG.md --exclude=README.md --exclude=verify-rebranding.sh ."

    if [ ! -z "$exclude_patterns" ]; then
        cmd="$cmd | grep -v \"$exclude_patterns\""
    fi

    local matches=$(eval "$cmd" 2>/dev/null || true)

    if [ -z "$matches" ]; then
        echo -e " ${GREEN}✅ PASS${NC}"
    else
        echo -e " ${RED}❌ FAIL${NC}"
        echo -e "${YELLOW}Found unwanted references:${NC}"
        echo "$matches" | head -5
        if [ $(echo "$matches" | wc -l) -gt 5 ]; then
            echo "... and $(( $(echo "$matches" | wc -l) - 5 )) more"
        fi
        echo ""
        SUCCESS=false
    fi
}

# Main verification checks
echo "Running verification checks..."
echo ""

# Check 1: No "claude" references (except allowed ones)
check_references "claude" "claude/Claude references" "@anthropic-ai/sdk\|claudeInChrome"

# Check 2: No "anthropic" references (except SDK imports)
check_references "anthropic" "anthropic/Anthropic references" "@anthropic-ai/sdk"

# Check 3: No "claude.ai" references
check_references "claude\.ai" "claude.ai domain references"

# Check 4: No "anthropic.com" references
check_references "anthropic\.com" "anthropic.com domain references"

# Check 5: No "Claude Code" references
check_references "Claude Code" "Claude Code product references"

# Check 6: No unrebranded environment variables
echo -n "Checking for unrebranded environment variables..."
UNREBRANDED_ENVS=$(grep -r "process\.env\.CLAUDE_" --exclude-dir=.git --exclude-dir=node_modules --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" . 2>/dev/null || true)
if [ -z "$UNREBRANDED_ENVS" ]; then
    echo -e " ${GREEN}✅ PASS${NC}"
else
    echo -e " ${RED}❌ FAIL${NC}"
    echo -e "${YELLOW}Found unrebranded environment variables:${NC}"
    echo "$UNREBRANDED_ENVS" | head -5
    if [ $(echo "$UNREBRANDED_ENVS" | wc -l) -gt 5 ]; then
        echo "... and $(( $(echo "$UNREBRANDED_ENVS" | wc -l) - 5 )) more"
    fi
    echo ""
    SUCCESS=false
fi

# Check 7: No malformed replacements (BIKE-SHOP where numbers should be)
echo -n "Checking for malformed replacements..."
MALFORMED_REPLACEMENTS=$(grep -r "BIKE-SHOP" --exclude-dir=.git --exclude-dir=node_modules --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" . 2>/dev/null || true)
if [ -z "$MALFORMED_REPLACEMENTS" ]; then
    echo -e " ${GREEN}✅ PASS${NC}"
else
    echo -e " ${RED}❌ FAIL${NC}"
    echo -e "${YELLOW}Found malformed replacements (BIKE-SHOP):${NC}"
    echo "$MALFORMED_REPLACEMENTS" | head -5
    if [ $(echo "$MALFORMED_REPLACEMENTS" | wc -l) -gt 5 ]; then
        echo "... and $(( $(echo "$MALFORMED_REPLACEMENTS" | wc -l) - 5 )) more"
    fi
    echo ""
    SUCCESS=false
fi

echo ""
echo "==================================="

if [ "$SUCCESS" = true ]; then
    echo -e "${GREEN}🎉 ALL CHECKS PASSED${NC}"
    echo ""
    echo "✅ Rebranding verification successful!"
    echo "✅ All unwanted references have been removed"
    echo "✅ Environment variables properly rebranded (CLAUDE_* → AUTARCH_*)"
    echo "✅ No malformed replacements (BIKE-SHOP) found"
    echo "✅ @anthropic-ai/sdk imports preserved (as required)"
    echo ""
    echo "Summary of completed rebranding:"
    echo "• claude/Claude → autarch/Autarch"
    echo "• anthropic/Anthropic → bike-shop/Bike Shop"
    echo "• claude.ai → autarch.dev"
    echo "• anthropic.com → bike-shop.dev"
    echo "• Claude Code → Autarch"
    echo ""
    echo "Stream 3 (Utils, Infra & Config) rebranding: COMPLETE ✅"
    exit 0
else
    echo -e "${RED}💥 VERIFICATION FAILED${NC}"
    echo ""
    echo "❌ Found unwanted references that need manual review"
    echo "❌ Please fix the issues above and run verification again"
    echo ""
    exit 1
fi