const express = require('express');
const store = require('../../Plugin/ScheduleManager/store');

module.exports = function(options) {
    const router = express.Router();

    router.get('/schedules', async (req, res) => {
        try {
            res.json(await store.read());
        } catch (error) {
            console.error('[AdminAPI] Error getting schedules:', error);
            res.status(500).json({ error: 'Failed' });
        }
    });

    router.post('/schedules', async (req, res) => {
        try {
            const { time, content } = req.body;
            if (!time || !content) return res.status(400).json({ error: 'Required fields missing' });
            const newSchedule = await store.save(time, content);
            res.json({ status: 'success', schedule: newSchedule });
        } catch (error) {
            if (error.code === 'INVALID_SCHEDULE') return res.status(400).json({ error: error.message });
            res.status(500).json({ error: 'Failed' });
        }
    });

    router.put('/schedules/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const { time, content } = req.body;
            if (!time || !content) return res.status(400).json({ error: 'Required fields missing' });

            const schedule = await store.save(time, content, id);
            if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
            res.json({ status: 'success', schedule });
        } catch (error) {
            if (error.code === 'INVALID_SCHEDULE') return res.status(400).json({ error: error.message });
            console.error('[AdminAPI] Error updating schedule:', error);
            res.status(500).json({ error: 'Failed' });
        }
    });

    router.delete('/schedules/:id', async (req, res) => {
        try {
            const { id } = req.params;
            if (!await store.remove(id)) return res.status(404).json({ error: 'Schedule not found' });
            res.json({ status: 'success' });
        } catch (error) {
            res.status(500).json({ error: 'Failed' });
        }
    });

    return router;
};
