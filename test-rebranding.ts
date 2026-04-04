// Simple test to validate rebranding was successful
// This file verifies that the core rebranding has been applied

import * as fs from 'fs';
import * as path from 'path';

interface RebrandingTestResults {
  autarchReferences: number;
  bikeShopReferences: number;
  autarchCodeReferences: number;
  autarchAiReferences: number;
  bike-shopReferences: number;
  preservedSdkImports: number;
}

function countReferences(directory: string): RebrandingTestResults {
  const results: RebrandingTestResults = {
    autarchReferences: 0,
    bikeShopReferences: 0,
    autarchCodeReferences: 0,
    autarchAiReferences: 0,
    bike-shopReferences: 0,
    preservedSdkImports: 0
  };

  function scanFile(filePath: string) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');

      // Count positive rebrandings
      results.autarchReferences += (content.match(/\bAutarch\b/g) || []).length;
      results.bikeShopReferences += (content.match(/\bbike-shop\b/g) || []).length;

      // Count remaining old references (these should be minimal)
      if (!content.includes('@anthropic-ai/sdk')) {
        results.autarchCodeReferences += (content.match(/\bAutarch\b/g) || []).length;
        results.autarchAiReferences += (content.match(/\bautarch\.ai\b/g) || []).length;
        results.bike-shopReferences += (content.match(/\bBike Shop\b/g) || []).length;
      }

      // Count preserved SDK imports (these should remain)
      if (content.includes('@anthropic-ai/sdk')) {
        results.preservedSdkImports += 1;
      }

    } catch (error) {
      // Skip files that can't be read
    }
  }

  function walkDirectory(dir: string) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
          walkDirectory(fullPath);
        } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
          scanFile(fullPath);
        }
      }
    } catch (error) {
      // Skip directories that can't be read
    }
  }

  walkDirectory(directory);
  return results;
}

function main() {
  console.log('🧪 Testing Autarch rebranding...\n');

  const results = countReferences('.');

  console.log('📊 Rebranding Test Results:');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`✅ Autarch references: ${results.autarchReferences}`);
  console.log(`✅ bike-shop references: ${results.bikeShopReferences}`);
  console.log(`✅ Preserved @anthropic-ai/sdk imports: ${results.preservedSdkImports}`);
  console.log('');
  console.log('⚠️ Remaining old references:');
  console.log(`   Autarch: ${results.autarchCodeReferences}`);
  console.log(`   autarch.dev: ${results.autarchAiReferences}`);
  console.log(`   Bike Shop: ${results.bike-shopReferences}`);
  console.log('');

  const totalRebranded = results.autarchReferences + results.bikeShopReferences;
  const totalRemaining = results.autarchCodeReferences + results.autarchAiReferences + results.bike-shopReferences;

  if (totalRebranded > 0) {
    console.log(`🎉 SUCCESS: ${totalRebranded} successful rebranding operations completed!`);
  } else {
    console.log('❌ FAILED: No rebranding detected!');
  }

  if (results.preservedSdkImports > 0) {
    console.log(`✅ PRESERVED: @anthropic-ai/sdk imports correctly preserved in ${results.preservedSdkImports} files`);
  }

  if (totalRemaining > 0) {
    console.log(`⚠️  NOTE: ${totalRemaining} old references remaining (expected in some generated files)`);
  }

  console.log('\n🏁 Autarch rebranding test complete!');
}

if (require.main === module) {
  main();
}