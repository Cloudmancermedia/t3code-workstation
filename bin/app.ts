#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { workstationConfig } from '../config/workstation-config';
import { WorkstationStack } from '../lib/workstation-stack';

const app = new App();

// Kept out of the repo: set it in ~/.cdk.json ({"context": {"budgetEmail": "..."}}) or pass -c budgetEmail=...
const budgetEmail = app.node.tryGetContext('budgetEmail');
if (!budgetEmail) {
  throw new Error('Missing context "budgetEmail". Pass -c budgetEmail=you@example.com or set it in ~/.cdk.json.');
}

new WorkstationStack(app, 'T3Workstation', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: workstationConfig.region },
  config: workstationConfig,
  budgetEmail,
});
