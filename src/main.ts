import './ui/styles.css';
import './ui/responsive.css';
import { App } from './ui/app';
import { installFocusNav } from './ui/focus-nav';

const root = document.getElementById('app');
if (root) {
  installFocusNav();
  new App(root);
}
