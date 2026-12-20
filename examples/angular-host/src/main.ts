import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { start } from 'qiankun';
import { AppComponent } from './app/app.component';
import './styles.css';

// Install routing notifications before the first shell link is clicked, even on the dashboard,
// so `navigateToUrl` and the `single-spa:routing-event` sync have something to land on.
// This shell runs zoneless: components read signals, and promise callbacks from qiankun
// write those signals directly, no zone.js patching to fight with.
start();

bootstrapApplication(AppComponent, {
  providers: [provideZonelessChangeDetection()],
}).catch((error: unknown) => {
  console.error(error);
});
