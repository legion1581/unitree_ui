import './ui/styles.css';
import './ui/responsive.css';
import { App } from './ui/app';
import { installFocusNav } from './ui/focus-nav';
import { installBackButton } from './ui/back';

const root = document.getElementById('app');
if (root) {
  installFocusNav();
  installBackButton();
  new App(root);
}
