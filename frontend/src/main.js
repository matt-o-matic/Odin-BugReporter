import { createApp } from 'vue';
import App from './App.vue';
import { themeChoice, applyTheme } from './preferences.js';
import './style.css';
applyTheme(themeChoice());
createApp(App).mount('#app');
