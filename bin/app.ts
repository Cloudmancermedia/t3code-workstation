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

// What agents may do in your account is your call, like the email: -c instanceManagedPolicies=ReadOnlyAccess
const policies = app.node.tryGetContext('instanceManagedPolicies');
const instanceManagedPolicies: string[] =
  policies === undefined
    ? workstationConfig.instanceManagedPolicies
    : Array.isArray(policies)
      ? policies
      : String(policies).split(',').map((p) => p.trim()).filter(Boolean);

new WorkstationStack(app, 'T3Workstation', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: workstationConfig.region },
  config: { ...workstationConfig, instanceManagedPolicies },
  budgetEmail,
});
