# Blanket Run

Need based winter relief operations for NGOs, collection centres, volunteers and coordinators.

## Workflow

1. An NGO submits needs for its registered shelter, including affected people, exposure severity and on-site stock.
2. The system recommends P0–P3 priority. The coordinator reviews, approves, partially approves, rejects or requests information.
3. The coordinator reserves available stock and assigns a roster volunteer. The volunteer accepts or declines.
4. The assigned distributor confirms physical pickup. The volunteer starts the route and records quantities and delivery evidence.
5. The NGO confirms receipt using its in-app code and records actual quantities. The coordinator resolves exceptions and verifies completion.

Physical stock, reservations, damaged stock and stock in transit are tracked separately. Available stock is physical minus reserved minus damaged. Cancelling before pickup releases reservations; dispatched stock is never automatically returned. Sensitive changes and their audit records are committed together. Notifications are persistent and refresh while a workspace is open.

## Local setup

Use Node.js 22 or newer and npm. From the folder containing package.json:

```powershell
npm ci
npm run dev:api
```

In a second terminal:

```powershell
npm run dev
```

Open the Vite URL printed in the terminal. The local API listens on port 4000 and Vite proxies /api to it. Use the demo role buttons to move through the workflow. The seeded NGO owns SH_01; the distributor operates CP_01; the volunteer is VOL_01.

```powershell
Invoke-RestMethod http://127.0.0.1:4000/api/health
Invoke-RestMethod http://127.0.0.1:4000/api/dashboard -Headers @{ 'x-demo-role' = 'COORDINATOR'; 'x-demo-email' = 'coordinator@blanketrun.org' }
```

Local demo headers are not authentication. Data is stored in backend/local/data/db.json. To reset sample data, stop the API and run `npm run reset:local`, then restart it.

## Checks

```powershell
npm test
npm run build
npm run lint
```

Tests cover workflow permissions, stock reservation, receipt and cancellation. The HTTP integration test requires loopback access and skips if the environment denies it.

## AWS deployment

The SAM template deploys API Gateway, Cognito, Lambda and DynamoDB. The Lambda uses the same workflow rules as the local API. DynamoDB transactions condition changes on the original records and write audit events and notifications with the changes.

### 4.1 Install and configure tools

Install AWS CLI v2 and AWS SAM CLI using the official AWS installation guides:

- AWS CLI: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html
- SAM CLI: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html

Verify in a new PowerShell window:

```powershell
aws --version
sam --version
```

Use an IAM Identity Center profile when your account provides one:

```powershell
aws configure sso
aws sso login
aws sts get-caller-identity
```

Do not paste AWS secret keys into source files, `.env` files or GitHub.

### 4.2 Validate and build the SAM backend

From the project root:

```powershell
sam validate --lint
sam build
```

If validation reports a template issue, do not deploy until it is resolved.

### 4.3 Deploy

```powershell
sam deploy --guided
```

Suggested choices:

- Stack name: `blanket-run`
- Region: `ap-south-1` (Mumbai) or another region you have selected
- Confirm changes before deploy: `Y`
- Allow SAM CLI IAM role creation: `Y`
- Save arguments to configuration: `Y`

Review the change set and IAM permissions before approving it. The template creates a Cognito User Pool and groups, an API Gateway HTTP API, a Lambda function, and a DynamoDB table with point-in-time recovery enabled.

When deployment completes, note these outputs:

- `ApiUrl`
- `UserPoolId`
- `UserPoolClientId`
- `DynamoDBTableName`

### 4.4 Seed AWS data

Install the backend AWS SDK dependencies:

```powershell
cd backend/aws
npm install
```

Set the DynamoDB table name from the SAM output, then seed the sample points and shelters:

```powershell
$env:TABLE_NAME = 'paste-the-DynamoDBTableName-output-here'
node seed.mjs
```

Return to the project root:

```powershell
cd ../..
```

Run the seed command only when you want to load or reset demo locations and the roster. It overwrites records with matching point, shelter, volunteer and issue keys, so do not run it against live operational data.

## 5. Create Cognito users and assign roles

The deployed API requires a valid Cognito JWT for operational routes. The browser sends the Cognito ID token in the `Authorization: Bearer ...` header and refreshes it while the refresh token remains valid. API Gateway checks the token, and the Lambda function checks the user's group, region and organization before allowing role-specific changes. The health check is public.

Create users from the Cognito User Pool console, or use AWS CLI. Example CLI commands (replace values):

```powershell
$USER_POOL_ID = 'paste-UserPoolId-output'
$REGION = 'ap-south-1'
$EMAIL = 'volunteer@example.com'

aws cognito-idp admin-create-user `
  --user-pool-id $USER_POOL_ID `
  --username $EMAIL `
  --user-attributes Name=email,Value=$EMAIL Name=email_verified,Value=true `
  --message-action SUPPRESS `
  --region $REGION
```

Set a permanent password for that user (replace the placeholder; do not commit it):

```powershell
aws cognito-idp admin-set-user-password `
  --user-pool-id $USER_POOL_ID `
  --username $EMAIL `
  --password 'Replace-With-A-Strong-Unique-Password!' `
  --permanent `
  --region $REGION
```

Assign the user to exactly the appropriate group:

```powershell
aws cognito-idp admin-add-user-to-group `
  --user-pool-id $USER_POOL_ID `
  --username $EMAIL `
  --group-name VOLUNTEER `
  --region $REGION
```

Use `NGO` for shelter operators, `DISTRIBUTOR` for collection-centre inventory staff, `VOLUNTEER` for assigned deliveries, and `COORDINATOR` for the Relief Operations Controller. A user with no group cannot use the app. Avoid putting one user in multiple operational roles unless you explicitly intend that access.

Every operational Cognito user must also have `custom:region_id` and `custom:organization_id` set to the scope of their records. Set the display organization with `custom:organization` if desired. For the pilot data:

```powershell
aws cognito-idp admin-update-user-attributes `
  --user-pool-id $USER_POOL_ID `
  --username $EMAIL `
  --user-attributes Name=custom:region_id,Value=AMETHI Name=custom:organization_id,Value=ORG_AMETHI_RELIEF Name=custom:organization,Value='Amethi Relief Network' `
  --region $REGION
```

For a volunteer, the email must also match an active volunteer profile in `backend/local/data/seed.json` before seeding AWS. Coordinator assignment checks the roster, availability, suspension and workload before changing a delivery.

## 6. Connect the frontend to AWS

Create a root `.env.local` for a local test against the deployed AWS API (do not commit this file):

```env
VITE_API_BASE_URL=https://your-api-id.execute-api.ap-south-1.amazonaws.com
VITE_COGNITO_USER_POOL_ID=ap-south-1_XXXXXXXXX
VITE_COGNITO_CLIENT_ID=your-cognito-app-client-id
```

Restart `npm run dev` after changing environment variables. The login screen switches from local demo mode to Cognito mode when both Cognito values are present.

For public hosting, push the code to your own GitHub repository and connect it in AWS Amplify Hosting. Add the same three `VITE_...` values in Amplify's environment-variable settings, then deploy. `amplify.yml` already defines `npm ci` and `npm run build`, with the `dist` folder as the deployment artifact. Set the SAM `FrontendOrigin` parameter to your Amplify domain on the next backend deployment instead of leaving it as `*`.

These `VITE_` values are public frontend configuration, not secrets. Never put AWS access keys, database credentials or private API keys in them.

## Operational limitations

The demo is not a production emergency response service. Verify identities, shelter ownership, roster and centre assignments before use. Existing deployments need ownership fields and operational scope populated on their records; seed only a demo table. Existing legacy deliveries do not automatically become approved requests.

Notifications and overdue checks refresh while the coordinator workspace is open. Add a scheduled worker and external delivery channels if alerts must arrive without an active session. Test the deployed Cognito and DynamoDB flow, concurrency, recovery and IAM permissions before handling real operations.
