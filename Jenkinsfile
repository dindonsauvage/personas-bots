pipeline {
    agent any

    parameters {
        string(name: 'DATA_DIR', defaultValue: '/srv/personas-bots/data', description: 'Directory where app data are stored (config, personas, models, indexes)')
    }

    stages {
        stage('Test') {
            steps {
                // The image only contains the runtime; tests run on the checkout in a throwaway Node 24 container.
                // They use the stub LLM: no key, no data directory needed.
                sh 'docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$WORKSPACE":/src -w /src node:24-slim sh -c "npm ci && npm run check-types && npm test"'
            }
        }

        stage('Build') {
            // Only master is deployed: in a multibranch job, a push of v2 must not replace the live bots.
            // A single-branch job has no BRANCH_NAME and keeps deploying as before.
            when { expression { env.BRANCH_NAME == null || env.BRANCH_NAME == 'master' } }
            steps {
                sh 'echo Data directory is: $DATA_DIR'
                sh 'docker compose build'
            }
        }

        stage('Deploy') {
            when { expression { env.BRANCH_NAME == null || env.BRANCH_NAME == 'master' } }
            steps {
                sh 'docker compose up -d'
            }
        }
    }
}
