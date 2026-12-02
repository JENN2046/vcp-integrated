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
export default defineConfig({ base:'/mobile/',plugins:[nativeMathFonts,vue()],
    build:{ assetsInlineLimit:0 } });
