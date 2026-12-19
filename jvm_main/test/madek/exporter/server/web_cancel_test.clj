(ns madek.exporter.server.web-cancel-test
  (:require
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.export.control :as control]
   [madek.exporter.server.web :as web]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils]))

(deftest cancel-does-not-mark-a-concurrently-restarted-export
  (testing "a restart installed after the lifecycle lock is released stays untouched"
    (reset! state/db {:download {:download-generation 1
                                 :download-finished false
                                 :cancel-requested false}})
    (with-redefs [utils/reset-http-conn-manager!
                  (fn []
                    (control/bump-generation!)
                    (swap! state/db assoc-in [:download :cancel-requested] false))]
      (is (= 204 (:status (web/cancel-download {})))))
    (let [download (:download @state/db)]
      (is (= 3 (:download-generation download)))
      (is (false? (:download-finished download)))
      (is (not (:download-cancelled download)))
      (is (false? (:cancel-requested download))))))

(deftest cancel-marks-its-own-generation
  (reset! state/db {:download {:download-generation 1
                               :download-finished false}})
  (is (= 204 (:status (web/cancel-download {}))))
  (let [download (:download @state/db)]
    (is (= 2 (:download-generation download)))
    (is (true? (:download-finished download)))
    (is (true? (:download-cancelled download)))))
