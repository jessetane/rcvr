#!/usr/bin/env node

import 'dotenv/config'
import { syncInfrastructure } from '../sync.js'

await syncInfrastructure()
