# Enterprise AI Analytics Platform

Enterprise AI Analytics Platform is a multi-tenant analytics application for consolidating operational data, generating business insights, and supporting forecasting and anomaly detection workflows.

## Core capabilities

- CSV, JSON, Excel, REST API, PostgreSQL, MySQL, MSSQL and accounting platform connectors
- Automated data profiling, normalization and semantic mapping
- Financial, sales, inventory, operations and insurance analytics
- Forecasting, anomaly detection and natural-language data exploration
- Role-based access control, tenant isolation and audit logging
- React web interface, Node.js API, Python ML service and .NET backend services

## Technology stack

- React 19, TypeScript, Vite and Tailwind CSS
- Node.js and Express
- PostgreSQL and SQLite
- Python and FastAPI
- .NET 8
- Docker Compose
- Capacitor for Android packaging

## Requirements

- Node.js 22 or later
- npm
- Docker Desktop for the containerized environment
- .NET 8 SDK when working with the backend services
- Python 3.12 when running the ML service outside Docker

## Installation

    npm install
    copy .env.example .env
    npm run dev

The application is available at http://localhost:3000 by default. Configure database connections and optional model providers in .env before using the related integrations.

## Production build

    npm run build
    npm start

## Docker

    docker compose up --build

Environment files, credentials, local databases, generated builds and uploaded data are excluded from version control. Use .env.example as the configuration reference and never commit a populated .env file.

## Project structure

    src/          Web application and Node.js services
    backend/      .NET backend services
    ml-service/   Python analytics service
    frontend/     Reference frontend application
    deploy/       Deployment resources
    infra/        Infrastructure configuration
    android/      Capacitor Android project

## License

See LICENSE for licensing information.
