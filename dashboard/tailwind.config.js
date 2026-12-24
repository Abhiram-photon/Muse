/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#070b14',
        panel: '#0d1526',
        panel2: '#111c33',
        line: '#1e2c47',
        accent: '#22d3ee',
        warn: '#f59e0b',
        danger: '#f43f5e',
        ok: '#34d399',
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
        sans: ['Inter', 'ui-sans-system', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
