import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createKafkaClient } from '../common/kafka.provider';
import { v4 as uuid } from 'uuid';
import type { Consumer, Producer } from 'kafkajs';

type PendingEntry = { resolve: (v: any) => void; reject: (e: any) => void };

@Injectable()
export class LoanSaga implements OnModuleInit {
  private logger = new Logger('LoanSaga');
  private kafkaBroker = process.env.KAFKA_BROKER || 'kafka:9092';
  private kafkaProducer!: Producer;

  // Map key: "<topic>:<applicationId>" -> pending promise handlers
  private pending = new Map<string, PendingEntry>();

  private readonly RESPONSE_TOPICS = [
    'kyc.completed',
    'credit.checked',
    'risk.checked',
    'blacklist.checked',
  ];

  async onModuleInit() {
    const kafka = createKafkaClient([this.kafkaBroker]);
    const kp = await import('../common/kafka.provider');
    this.kafkaProducer = await kp.createProducer(kafka);
    await Promise.all(this.RESPONSE_TOPICS.map(topic => this.startResponseConsumer(topic)));
    this.logger.log('All saga response consumers ready');
  }

  private async startResponseConsumer(topic: string) {
    const kafka = createKafkaClient([this.kafkaBroker]);
    const kp = await import('../common/kafka.provider');
    const groupId = `loan-saga-${topic}`;
    const consumer: Consumer = await kp.createConsumer(kafka, groupId);
    await consumer.subscribe({ topic, fromBeginning: false });
    consumer
      .run({
        eachMessage: async ({ message }: any) => {
          const applicationId = message.key?.toString();
          if (!applicationId) return;
          const entry = this.pending.get(`${topic}:${applicationId}`);
          if (!entry) return;
          this.pending.delete(`${topic}:${applicationId}`);
          try {
            entry.resolve(JSON.parse(message.value!.toString()));
          } catch (err) {
            entry.reject(err);
          }
        },
      })
      .catch(err => this.logger.error(`Consumer error on ${topic}: ${err}`));
    this.logger.log(`Response consumer started: ${topic}`);
  }

  private waitForEvent(topic: string, applicationId: string, timeoutMs = 20000): Promise<any> {
    return new Promise((resolve, reject) => {
      const mapKey = `${topic}:${applicationId}`;
      const timer = setTimeout(() => {
        this.pending.delete(mapKey);
        reject(new Error(`Timeout waiting for ${topic} for ${applicationId}`));
      }, timeoutMs);
      this.pending.set(mapKey, {
        resolve: (payload: any) => { clearTimeout(timer); resolve(payload); },
        reject: (err: any) => { clearTimeout(timer); reject(err); },
      });
    });
  }

  async execute(applyLoanDto: any) {
    const applicationId = applyLoanDto.applicationId || uuid();

    if (!this.kafkaProducer) throw new Error('Kafka producer not available');

    const kycPromise       = this.waitForEvent('kyc.completed',    applicationId);
    const creditPromise    = this.waitForEvent('credit.checked',   applicationId);
    const riskPromise      = this.waitForEvent('risk.checked',     applicationId);
    const blacklistPromise = this.waitForEvent('blacklist.checked', applicationId);

    await this.kafkaProducer.send({
      topic: 'loan.requested',
      messages: [{ key: applicationId, value: JSON.stringify({ applicationId, ...applyLoanDto }) }],
    });
    this.logger.log(`loan.requested emitted for ${applicationId}`);

    try {
      const kyc = await kycPromise;
      this.logger.log(`KYC result for ${applicationId}: ${kyc.kycStatus}`);

      if (kyc.kycStatus !== 'PASSED') {
        await this.kafkaProducer.send({ topic: 'loan.cancelled', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, reason: 'KYC_FAILED', cancelledAt: new Date().toISOString() }) }] });
        await this.kafkaProducer.send({ topic: 'audit.logged', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, eventName: 'loan.cancelled', payload: kyc, recordedAt: new Date().toISOString() }) }] });
        return { applicationId, status: 'REJECTED', reason: 'KYC_FAILED' };
      }

      const credit = await creditPromise;
      this.logger.log(`Credit result for ${applicationId}: score=${credit.score}`);

      if (credit.decision === 'FAIL') {
        await this.kafkaProducer.send({ topic: 'loan.cancelled', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, reason: 'CREDIT_REJECT', cancelledAt: new Date().toISOString() }) }] });
        await this.kafkaProducer.send({ topic: 'audit.logged', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, eventName: 'loan.cancelled', payload: credit, recordedAt: new Date().toISOString() }) }] });
        return { applicationId, status: 'REJECTED', reason: 'CREDIT_FAIL' };
      }

      const risk = await riskPromise;
      this.logger.log(`Risk result for ${applicationId}: ${risk.risk}`);

      const blacklist = await blacklistPromise;
      this.logger.log(`Blacklist result for ${applicationId}: blacklisted=${blacklist.blacklisted}`);

      if (blacklist.blacklisted) {
        await this.kafkaProducer.send({ topic: 'loan.cancelled', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, reason: 'BLACKLISTED', cancelledAt: new Date().toISOString() }) }] });
        await this.kafkaProducer.send({ topic: 'audit.logged', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, eventName: 'compensation.blacklist', payload: blacklist, recordedAt: new Date().toISOString() }) }] });
        await this.kafkaProducer.send({ topic: 'loan.rolledback', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, rolledBackAt: new Date().toISOString() }) }] });
        return { applicationId, status: 'REJECTED', reason: 'BLACKLISTED' };
      }

      await this.kafkaProducer.send({ topic: 'loan.approved', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, approvedAt: new Date().toISOString() }) }] });
      await this.kafkaProducer.send({ topic: 'audit.logged', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, eventName: 'loan.approved', payload: {}, recordedAt: new Date().toISOString() }) }] });
      return { applicationId, status: 'APPROVED' };

    } catch (err) {
      this.logger.error(`Saga error for ${applicationId}: ${err.message || err}`);
      await this.kafkaProducer.send({ topic: 'loan.cancelled', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, reason: 'SAGA_ERROR', cancelledAt: new Date().toISOString(), error: String(err) }) }] }).catch(() => {});
      await this.kafkaProducer.send({ topic: 'audit.logged', messages: [{ key: applicationId, value: JSON.stringify({ applicationId, eventName: 'saga.error', payload: String(err), recordedAt: new Date().toISOString() }) }] }).catch(() => {});
      return { applicationId, status: 'ERROR', message: String(err) };
    }
  }
}
