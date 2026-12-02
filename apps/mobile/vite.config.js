import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
// The native distribution ships WOFF2, not its legacy WOFF/TTF fallbacks.
const nativeMathFonts = {
    name:'native-math-fonts',
    enforce:'pre',
    transform(code,id) {
        if (!id.endsWith('/vendor/katex.min.css')) return;
        return code.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g,'');
    }
};
const nativeChartSandbox = {
    name: 'native-chart-sandbox',
    generateBundle() {
        const files = {
            'native-chart/chart-sandbox.html': 'Chartmodules/chart-sandbox.html',
            'native-chart/chart-sandbox.js': 'Chartmodules/chart-sandbox.js',
            'vendor/anime.min.js': 'vendor/anime.min.js',
            'vendor/three.min.js': 'vendor/three.min.js',
            'vendor/pixi.min.js': 'vendor/pixi.min.js',
            'vendor/pixi-unsafe-eval.min.js': 'vendor/pixi-unsafe-eval.min.js'
        };
        for (const [fileName, source] of Object.entries(files)) {
            this.emitFile({ type: 'asset', fileName, source: readFileSync(new URL('../desktop/' + source, import.meta.url)) });
        }
    }
};
export default defineConfig({ base:'/mobile/',plugins:[nativeMathFonts,nativeChartSandbox,vue()],
    build:{ assetsInlineLimit:0 } });
